const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const readline = require('node:readline');
const { randomBytes, randomUUID, scrypt } = require('node:crypto');
const mysql = require('mysql2/promise');

const scryptAsync = promisify(scrypt);
const setupLockName = 'mums-backpackers-admin-bootstrap';

function parseEnvFile(filename) {
  if (!fs.existsSync(filename)) return {};

  const values = {};
  for (const line of fs.readFileSync(filename, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;

    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
      if (match[2].trim().startsWith('"')) {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
      }
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    values[match[1]] = value;
  }
  return values;
}

function loadDatabaseConfig() {
  const root = process.cwd();
  const env = {
    ...parseEnvFile(path.join(root, '.env')),
    ...parseEnvFile(path.join(root, '.env.local')),
    ...process.env,
  };
  const required = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'];
  const missing = required.filter((key) => !env[key]);
  if (missing.length) {
    throw new Error(`Missing database configuration: ${missing.join(', ')}`);
  }

  const port = Number(env.DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be a valid TCP port.');
  }

  return {
    host: env.DB_HOST,
    port,
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    ssl: env.DB_SSL === 'false' ? undefined : { rejectUnauthorized: true },
    connectTimeout: 10000,
  };
}

function promptLine(question) {
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    terminal.question(question, (answer) => {
      terminal.close();
      resolve(answer);
    });
  });
}

function promptSecret(question) {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    return Promise.reject(new Error('Run this command in an interactive terminal to enter the password securely.'));
  }

  return new Promise((resolve, reject) => {
    readline.emitKeypressEvents(input);
    const wasRaw = input.isRaw;
    let value = '';
    let settled = false;

    const cleanup = () => {
      input.removeListener('keypress', onKeypress);
      input.setRawMode(wasRaw);
      input.pause();
    };

    const onKeypress = (character, key) => {
      if (key.name === 'return' || key.name === 'enter') {
        settled = true;
        cleanup();
        process.stdout.write('\n');
        resolve(value);
        return;
      }
      if (key.ctrl && key.name === 'c') {
        settled = true;
        cleanup();
        process.stdout.write('\n');
        reject(new Error('Password entry cancelled.'));
        return;
      }
      if (key.name === 'backspace') {
        value = value.slice(0, -1);
        return;
      }
      if (!key.ctrl && !key.meta && character) value += character;
    };

    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    input.on('keypress', onKeypress);

    process.once('SIGINT', () => {
      if (settled) return;
      settled = true;
      cleanup();
      process.stdout.write('\n');
      reject(new Error('Password entry cancelled.'));
    });
  });
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await scryptAsync(password, Buffer.from(salt, 'hex'), 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return { salt, hash: key.toString('hex') };
}

async function createAdmin(email, password) {
  const connection = await mysql.createConnection(loadDatabaseConfig());
  let lockAcquired = false;
  try {
    const [lockRows] = await connection.query('SELECT GET_LOCK(?, 5) AS acquired', [setupLockName]);
    if (Number(lockRows[0]?.acquired) !== 1) {
      throw new Error('Could not acquire the admin account creation lock.');
    }
    lockAcquired = true;

    const [existingAdmins] = await connection.execute(
      'SELECT id FROM admin_users WHERE email = ? LIMIT 1',
      [email],
    );
    if (existingAdmins.length) {
      throw new Error('An administrator with that email already exists.');
    }

    const { salt, hash } = await hashPassword(password);
    await connection.execute(
      `INSERT INTO admin_users (id, email, password_hash, password_salt)
       VALUES (?, ?, ?, ?)`,
      [randomUUID(), email, hash, salt],
    );
  } finally {
    if (lockAcquired) {
      await connection.query('SELECT RELEASE_LOCK(?)', [setupLockName]);
    }
    await connection.end();
  }
}

async function main() {
  const suppliedEmail = process.argv[2];
  const email = (suppliedEmail || await promptLine('New administrator email: ')).trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Enter a complete, valid email address.');
  }

  const password = await promptSecret('New password (12-128 characters; input hidden): ');
  if (password.length < 12 || password.length > 128) {
    throw new Error('The password must be between 12 and 128 characters.');
  }
  const confirmation = await promptSecret('Confirm password (input hidden): ');
  if (password !== confirmation) {
    throw new Error('The passwords do not match.');
  }

  await createAdmin(email, password);
  console.log(`Administrator created: ${email}`);
}

main().catch((error) => {
  console.error(error.message || 'Administrator creation failed.');
  process.exitCode = 1;
});

import { existsSync, mkdirSync } from 'fs';
import { chmod, writeFile } from 'fs/promises';
import { join, resolve } from 'path';

const RELEASES = 'https://github.com/zveltio-devs/zveltio/releases/download';

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');

/** `openssl rand -hex 32` for every key the release's compose file asks for. */
function envFile(port: number): string {
  return `# Secrets of this installation. Never commit this file, and never replace a key
# once there is data: encrypted fields and sessions depend on them.
POSTGRES_PASSWORD=${secret()}
VALKEY_PASSWORD=${secret()}
BETTER_AUTH_SECRET=${secret()}
FIELD_ENCRYPTION_KEY=${secret()}
MAIL_ENCRYPTION_KEY=${secret()}
S3_ACCESS_KEY=${secret().slice(0, 20)}
S3_SECRET_KEY=${secret()}
METRICS_TOKEN=${secret()}

PORT=${port}
# The address people open. Links in mail and sign-in depend on it.
BETTER_AUTH_URL=http://localhost:${port}
`;
}

function fail(message: string): never {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

/**
 * A directory that `docker compose up -d` starts: the release's own compose file
 * and an `.env` with every secret it asks for.
 */
export async function initCommand(name = '.', opts: { port: string; release: string }) {
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be 1 to 65535.');
  const dir = resolve(name);
  const composePath = join(dir, 'docker-compose.yml');
  if (existsSync(composePath)) fail(`${composePath} exists. Choose another directory.`);

  // First, so that a failed download leaves nothing behind.
  const release = opts.release.replace(/^v/, '');
  const url = `${process.env.ZVELTIO_RELEASES_URL ?? RELEASES}/v${release}/docker-compose.yml`;
  let compose: string;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    compose = await res.text();
  } catch (err) {
    fail(`Cannot download ${url}: ${(err as Error).message}`);
  }

  mkdirSync(dir, { recursive: true });
  // An existing .env holds secrets a running install depends on: the new values go beside it.
  const envName = existsSync(join(dir, '.env')) ? '.env.generated' : '.env';
  const envPath = join(dir, envName);
  // Owner-only: it holds secrets. `mode` applies only when the file is created.
  await writeFile(envPath, envFile(port), { mode: 0o600 });
  await chmod(envPath, 0o600);
  await writeFile(composePath, compose);
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) await writeFile(ignore, '.env\n.env.generated\n');

  console.log(`\n✅ Zveltio ${release} is ready to start in ${dir}\n`);
  if (envName !== '.env') {
    console.log(
      `   Kept the existing .env. The new values are in ${envName}: copy what is missing.\n`,
    );
  }
  console.log(`Next steps:
${name === '.' ? '' : `  cd ${name}\n`}  docker compose up -d

  # The first administrator; the password is read without echo.
  read -rs PASSWORD
  printf '%s' "$PASSWORD" | docker compose run -T --rm engine create-god --email you@example.com

  Studio:  http://localhost:${port}/admin
`);
}

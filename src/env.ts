import { OLD_ENV_PREFIX } from './compat.ts';

/**
 * A setting from the environment, by its name after "CO_OP_MODE_", such as RELAY_PASSWORD. When that is not set,
 * the name it had before the rename is read: the relay's host sets them that way, and so did people before.
 */
export function setting(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`CO_OP_MODE_${name}`] ?? env[`${OLD_ENV_PREFIX}${name}`];
}

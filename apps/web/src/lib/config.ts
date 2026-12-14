// Per-server connection details resolved from a user's saved bot config.
// The web server never reads a config file from disk: every request acts
// for the signed-in user only.
export interface DiscVaultConfig {
  botToken: string;
  guildId: string;
  vaultChannelIds: string[];
  manifestChannelId: string;
}

import { REST } from "@discordjs/rest";

export interface DiscordClientConfig {
  botToken: string;
  /**
   * Longest rate-limit wait to sit out before failing the request instead.
   * Default 15 s, so a web request never hangs for minutes when Discord (or its
   * Cloudflare edge) throttles us. The CLI passes Infinity to keep waiting.
   */
  maxRateLimitWaitMs?: number;
}

export function createDiscordClient(config: DiscordClientConfig): REST {
  const maxWait = config.maxRateLimitWaitMs ?? 15_000;
  const rest = new REST({
    version: "10",
    timeout: 30_000,
    // Logged here because this runs for every rate limit, while the
    // "rateLimited" event does not fire for every kind (e.g. a block on our IP).
    rejectOnRateLimit: (info) => {
      const reject = info.retryAfter > maxWait;
      console.warn(
        `[discord] rate limited: ${info.method} ${info.route} retry in ${Math.round(info.retryAfter / 1000)}s` +
          ` (global=${info.global}, scope=${info.scope}, limit=${info.limit})${reject ? " - failing request" : ""}`
      );
      return reject;
    },
  });
  return rest.setToken(config.botToken);
}

export class RateLimitError extends Error {
  constructor(
    public readonly retryAfterMs: number,
    message: string
  ) {
    super(message);
    this.name = "RateLimitError";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

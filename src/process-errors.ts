import { DiscordAPIError } from "discord.js";

export function installProcessErrorHandlers() {
  const report = (origin: string, error: unknown) => {
    if (error instanceof DiscordAPIError) {
      const message = "message" in error.rawError ? error.rawError.message : "Request failed.";
      console.error(`${origin}: Discord API error [${error.code}]: ${message}`);
      return;
    }
    if (!(error instanceof Error)) {
      console.error(`${origin}: non-Error rejection or exception`);
      return;
    }
    // Log stack locations, omitting the first line and any embedded request URL.
    console.error(
      `${origin}: ${error.name}`,
      error.stack
        ?.split("\n")
        .filter((line) => line.startsWith("    at "))
        .join("\n"),
    );
    const code = "code" in error ? error.code : undefined;
    if (code === "ERR_WORKER_OUT_OF_MEMORY" || code === "ERR_MEMORY_ALLOCATION_FAILED")
      process.exit(1);
  };
  process.on("unhandledRejection", (error) => report("Unhandled rejection", error));
  process.on("uncaughtException", (error) => report("Uncaught exception", error));
}

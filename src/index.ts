export * from "./config.ts";
export * from "./logger.ts";
export * from "./database.ts";
export * from "./router.ts";
export * from "./personality.ts";
export * from "./opencode_client.ts";
export * from "./session_manager.ts";
export * from "./permissions.ts";
export * from "./tools/direct_tools.ts";
export * from "./search.ts";
export * from "./models/provider.ts";
export * from "./memory/memory_manager.ts";
export * from "./agent/agent_dispatcher.ts";
export * from "./voice/voice_service.ts";
export * from "./core.ts";
export * from "./ui/server.ts";

export { startService } from "./service.ts";
import { runService } from "./service.ts";
import { pathToFileURL } from "node:url";
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runService().catch(error=>{console.error(error.message);process.exitCode=1;});
}

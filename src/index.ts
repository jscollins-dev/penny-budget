import type { AppEnv } from "./env";
import { log } from "./log";
import { runScheduled } from "./jobs";
import { route } from "./router";

export default {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      log("request_failed", { name: error instanceof Error ? error.name : "error" });
      if (message.includes("no such table")) {
        return new Response("Penny's database has no tables yet. Apply the D1 migrations, then reload.", {
          status: 500,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return Response.json({ error: "internal" }, { status: 500 });
    }
  },
  async scheduled(controller: ScheduledController, env: AppEnv): Promise<void> {
    try {
      await runScheduled(controller, env);
    } catch (error) {
      log("schedule_failed", { name: error instanceof Error ? error.name : "error" });
      throw error;
    }
  },
} satisfies ExportedHandler<AppEnv>;

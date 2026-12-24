#!/usr/bin/env node
import { main } from "../dist/server.js";

main().catch((error) => {
  console.error("[re-ssh-util] fatal:", error);
  process.exit(1);
});

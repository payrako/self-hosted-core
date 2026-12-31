import { start } from "./bootstrap/api";
export { start };
if (require.main === module)
  start().catch(() => {
    console.error("API startup failed. Check sandbox variables and port.");
    process.exitCode = 1;
  });

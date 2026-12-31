import { work } from "./bootstrap/worker";
if (require.main === module)
  work().catch(() => {
    console.error("Worker startup failed. Check sandbox configuration.");
    process.exitCode = 1;
  });

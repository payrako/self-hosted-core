import { migrate, pool } from "./platform/postgres";
if (require.main === module) migrate().finally(() => pool.end());

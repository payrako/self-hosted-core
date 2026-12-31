import { pool } from "./platform/postgres";
import { historical } from "./bootstrap/fixtures";
if (require.main === module)
  historical()
    .then((n) => console.log("Imported sandbox samples:", n))
    .finally(() => pool.end());

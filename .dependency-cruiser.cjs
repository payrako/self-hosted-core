const { readdirSync } = require("node:fs");

const modules = readdirSync("src/modules", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const plugins = readdirSync("src/psp", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const deny = (name, from, to) => ({ name, severity: "error", from, to });

module.exports = {
  forbidden: [
    deny("no-cycles", {}, { circular: true }),
    deny(
      "only-composition-can-load-psps",
      {
        path: "^src/",
        pathNot: [
          "^src/psp/",
          "^src/bootstrap/",
          "^src/contracts\\.ts$",
          "^src/transport/v1/schemas\\.ts$",
        ],
      },
      { path: "^src/psp/" },
    ),
    ...plugins.map((id) =>
      deny(
        "psp-" + id + "-uses-connector-port",
        { path: "^src/psp/" + id + "/" },
        {
          path: "(^src/|node_modules/(pg|@nestjs)/)",
          pathNot: [
            "^src/psp/" + id + "/",
            "^src/modules/connectors/public-api\\.ts$",
          ],
        },
      ),
    ),

    deny("no-unresolved-imports", {}, { couldNotResolve: true }),
    deny(
      "kernel-has-no-outside-dependencies",
      { path: "^src/shared-kernel/" },
      { pathNot: "^src/shared-kernel/" },
    ),
    deny(
      "only-bootstrap-composes-adapters",
      { path: "^src/(modules|shared-kernel|platform|transport)/" },
      { path: "^src/bootstrap/" },
    ),
    deny(
      "no-sql-in-controllers",
      { path: "/presentation/" },
      { path: "(^src/platform/postgres|/infrastructure/|node_modules/pg/)" },
    ),
    deny(
      "transport-uses-public-apis",
      { path: "^src/transport/" },
      { path: "^src/modules/[^/]+/(?!public-api\\.ts$)" },
    ),
    deny(
      "adapters-cannot-import-controllers",
      { path: "/infrastructure/" },
      { path: "/presentation/" },
    ),
    deny(
      "no-auth-adapter-in-business-logic",
      { path: "/modules/[^/]+/(domain|application)/" },
      { path: "^src/modules/identity/public-api" },
    ),
    deny(
      "platform-has-no-feature-dependencies",
      { path: "^src/platform/" },
      { path: "^src/(transport|modules)/" },
    ),
    ...modules.flatMap((name) => {
      const own = "^src/modules/" + name + "/";
      const foreign = "^src/modules/(?!" + name + "/)[^/]+/";
      return [
        deny(
          name + "-public-api-only",
          { path: own },
          { path: foreign + "(?!public-api\\.ts$)" },
        ),
        deny(
          name + "-pure-domain",
          { path: own + "domain/" },
          {
            pathNot: [
              "^src/shared-kernel/",
              own + "domain/",
              foreign + "public-api\\.ts$",
            ],
          },
        ),
        deny(
          name + "-application-only-depends-inward",
          { path: own + "application/" },
          {
            pathNot: [
              "^src/shared-kernel/",
              own + "(domain|application)/",
              foreign + "public-api\\.ts$",
            ],
          },
        ),
      ];
    }),
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["node", "require", "default"],
    },
  },
};

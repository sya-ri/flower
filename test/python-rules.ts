import { fastapiRules } from "../addons/fastapi/src/index.ts";
import { sqlmodelRules } from "../addons/sqlmodel/src/index.ts";
import { sqlalchemyRules } from "../addons/sqlalchemy/src/index.ts";
import { pythonHttpRules } from "../addons/python-http/src/index.ts";
import { pythonSqlRules } from "../addons/python-sql/src/index.ts";
/**
 * Compose explicitly selected Python ecosystem rules in integration tests.
 */
export const pythonRules = [
  fastapiRules,
  sqlmodelRules,
  sqlalchemyRules,
  pythonHttpRules,
  pythonSqlRules,
];

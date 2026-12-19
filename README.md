# Table Faker

**tablefaker** is a Node.js / TypeScript library and CLI that generates realistic synthetic table data from a YAML schema. Describe your tables, columns and relationships in YAML, write each column's generation logic as a short Python-style expression, and export the result as JS records, CSV, JSON, SQL, Excel, Parquet or Delta Lake.

## ✨ Key Features
- **Simple YAML schema**: tables, columns, `row_id`, primary/foreign keys, `copy_from_fk`, foreign key distributions, `null_percentage`, `type`, `parquet_type`, multi-line `data` blocks with `return`, `python_import` and `community_providers`.
- **Expressions run natively in Node.** A built-in Python-subset interpreter evaluates `data` expressions. Available in every expression: `fake` (Faker-style API with the familiar method names), `random` (Mersenne Twister, fully reproducible with a seed), `datetime`, `math`, `string`, `calendar`, `collections`, `itertools`, `functools` and `dateutil`.
- **Deterministic**: set `seed` and every run produces the same data.
- **Output formats**: JS records, CSV, JSON, SQL insert scripts, Excel (.xlsx), Parquet and Delta Lake. No native dependencies.
- **Extras**: an [AI agent skill](#-ai-agent-skill) for writing YAML, CLI, Avro/CSV → YAML, YAML → JSON, relationship YAML, Snowflake-style semantic views, and LLM-generated business metrics.

## 📦 Installation
```bash
npm install tablefaker
```
Requires Node.js ≥ 22.12. The package is ESM only.

## 🚀 Quick start
```ts
import * as tablefaker from 'tablefaker';

// exports to the current folder in csv format
tablefaker.toCsv('test_table.yaml');

// sql insert scripts (identifiers are emitted exactly as written, e.g. [schema].[dbo].[table])
tablefaker.toSql('test_table.yaml');

// all tables as json / parquet / deltalake into a folder
tablefaker.toJson('test_table.yaml', './target_folder');
tablefaker.toParquet('test_table.yaml', './target_folder');
tablefaker.toDeltalake('test_table.yaml', './target_folder');

// a single table to a file
tablefaker.toExcel('test_table.yaml', './target_folder/person.xlsx', 'person');

// in-memory rows: { tableName: Array<Record<string, unknown>> }
const tables = tablefaker.toRecords('test_table.yaml');
console.log(tables.person.slice(0, 3));

// a config object works anywhere a path does
tablefaker.toCsv({ tables: [{ table_name: 'person', row_count: 5, columns: [{ column_name: 'id', data: 'row_id' }] }] }, './out');
```

Every `to*` function takes `(configSource, targetFilePath = null, tableName = null, options = {})`. The options are:

| option | meaning |
| --- | --- |
| `seed` | overrides `config.seed` |
| `inferAttrs` | overrides `config.infer_entity_attrs_by_name` (`true`/`false`/`'true'`/`'false'`) |
| `customFunction` | a function, an array of functions, or `{ name: fn }`; each one is callable by name from `data` |
| `fakeProvider` | a provider class (or object), or an array of them; its methods become `fake.<method>()` |

For a lower-level API, `new TableFaker().toFrames(...)` returns typed column frames (each column has a dtype such as `Int64`, `float64`, `string` or `datetime64[ns]`).

## 🧾 YAML schema reference
```yaml
version: 1

config:
  locale: <locale_string>                      # e.g. en_US
  seed: <integer>                              # deterministic seed applied to random, Faker and null selection
  infer_entity_attrs_by_name: <true|false>     # enable `data: auto` name inference
  python_import:
    - <module_name>                            # .py or .js/.mjs file next to the YAML, a stdlib module, or an npm package
  community_providers:
    - <module(ClassName)>                      # e.g. faker_education(SchoolProvider)

tables:
  - table_name: <table_name>
    row_count: <integer>                       # optional, default 10
    start_row_id: <integer>                    # optional, default 1
    export_file_count: <integer>
    export_file_row_count: <integer>
    export_file_name: <string>                 # optional: custom file name (without extension)

    columns:
      - column_name: <column_name>
        data: <package>.<function_name>() | <hardcoded_value> | <column_reference> | auto | None
              # multi-line Python block using | (must return a value)
        is_primary_key: <true|false>
        type: string | int32 | int64 | float | boolean | ...   # column dtype
        parquet_type: int32 | int64 | string | timestamp[us] | decimal128(10, 2)
        null_percentage: <0.0-1.0, or 0-100, or "10%">
        description: <string>

# Variables available inside `data` expressions:
#   fake, random, datetime, date, timedelta, time, timezone, tzinfo, UTC, MINYEAR, MAXYEAR, math, string, row_id
# Helper functions:
#   foreign_key(parent_table, parent_pk_column, distribution="uniform", param=None, parent_attr=None, weights=None, is_unique=False)
#   copy_from_fk(parent_table, foreign_key_column (this table), parent_attr)
```

Example:
```yaml
version: 1
config:
  locale: en_US
  seed: 42
tables:
  - table_name: person
    row_count: 10
    start_row_id: 101
    columns:
      - column_name: id
        data: row_id
        is_primary_key: true
      - column_name: first_name
        data: fake.first_name()
        type: string
      - column_name: last_name
        data: fake.last_name()
      - column_name: full_name
        data: first_name + " " + last_name
      - column_name: age
        data: fake.random_int(18, 90)
        type: int32
      - column_name: gender
        data: random.choice(["male", "female"])
        null_percentage: 0.5
      - column_name: today
        data: datetime.today().strftime('%Y-%m-%d')
      - column_name: discount_eligibility
        data: |
          if age < 25 or age > 60:
            return True
          else:
            return False
  - table_name: employee
    row_count: 20
    columns:
      - column_name: id
        data: row_id
      - column_name: person_id
        data: foreign_key("person", "id", distribution="zipf", param=1.2)
      - column_name: full_name
        data: copy_from_fk("person", "person_id", "full_name")
      - column_name: salary
        data: None
        type: float
```
More examples are in [`samples/`](samples) and [`tests/test_table.yaml`](tests/test_table.yaml).

Rules:
- Parent tables must be defined before child tables.
- Rows are evaluated in two phases. Primary keys, foreign keys and expressions that don't reference other columns run first. Expressions that reference other columns run next, in YAML order.
- `foreign_key` distributions are `uniform` (default), `zipf` (`param` = exponent) and `weighted_parent` (`parent_attr` + `weights`). `is_unique=True` gives one-to-one keys. All of them are deterministic for a fixed seed.
- `export_file_count` overrides `export_file_row_count`. `parquet_type` is used only for Parquet (and Delta Lake) output.

## 🧩 Plugins (`python_import`)
`python_import` resolves each module name in this order:
1. a built-in stdlib module (`random`, `datetime`, `math`, `string`, `json`, `re`, `time`, `uuid`, `decimal`, `calendar`, `collections`, `itertools`, `functools`, `dateutil`, plus `os`, `os.path` and `sys`);
2. a **Python file** `<name>.py` next to the YAML (or in the current directory), run by the embedded interpreter. `from tablefaker.plugin_loader import tf_expose` and `@tf_expose()` are supported;
3. a **JavaScript module** `<name>.js` / `.mjs` / `.cjs` next to the YAML;
4. an **npm package** resolvable from the YAML's folder.

```js
// helpers.mjs (next to the YAML)
export const tier = (n) => (n > 5 ? 'gold' : 'silver');
```
```yaml
config:
  python_import: [helpers]
...
      - column_name: tier
        data: helpers.tier(id * 3)
```

## 🧰 Custom Faker Providers
```ts
import { toCsv, SchoolProvider } from 'tablefaker';

class ColorProvider {
  constructor(generator) { this.generator = generator; }   // the fake object
  fav_color() { return this.generator.random.choice(['red', 'green', 'blue']); }
}
toCsv('test_table.yaml', './target_folder', null, { fakeProvider: [ColorProvider, SchoolProvider] });
```
The `faker_education` community provider (`SchoolProvider`: `school_name`, `school_district`, `school_level`, ...) is built in, so `community_providers: [faker_education(SchoolProvider)]` works without installing anything.

## 🧩 Custom Functions
```ts
import { toCsv } from 'tablefaker';
let n = 0;
function get_level() { return `level ${++n % 5 + 1}`; }
toCsv('test_table.yaml', './target_folder', null, { customFunction: get_level });
```
```yaml
      - column_name: level
        data: get_level()
```

## 🖥️ CLI
```bash
npx tablefaker --help
```
```bash
npx tablefaker --config test_table.yaml
```
```bash
npx tablefaker --config test_table.yaml --file_type sql --target ./out
```
```bash
npx tablefaker --config test_table.yaml --file_type parquet --target ./out/person.parquet --seed 123 --infer-attrs true
```
```bash
npx tablefaker --config test_table.yaml --relationships
```
```bash
npx tablefaker --config test_table.yaml --semantic-view --llm-config llm.config
```
```bash
npx tablefaker --generate-metrics test_table_semantic_view.yml --num-metrics 10 --llm-config llm.config
```
`--file_type` accepts `csv` (default), `json`, `excel`, `parquet`, `deltalake` and `sql`.

## 🧬 Converters and metadata
```ts
import { avroToYaml, csvToYaml, yamlToJson, generateRelationships, generateSemanticView, generateModelMetrics } from 'tablefaker';

avroToYaml('tests/test_person.avsc', 'person.yaml');
csvToYaml('tests/test_person.csv', 'person.yaml');
yamlToJson('test_table.yaml', 'test_table.json');
generateRelationships('test_table.yaml');              // test_table_table_relationships.yml
await generateSemanticView('test_table.yaml');          // test_table_semantic_view.yml
await generateModelMetrics('test_table_semantic_view.yml', 'llm.config', 10);  // needs an enabled LLM
```
The LLM features use any OpenAI-compatible chat completions endpoint through `fetch`; no extra package is needed. Copy [`llm.config.example`](llm.config.example) to `llm.config`, or call `createSampleConfig()`.

## 🤖 AI agent skill
The repo includes an agent skill, [`skills/tablefaker/SKILL.md`](skills/tablefaker/SKILL.md), that teaches Claude (and other agents that support the `SKILL.md` format) to write valid tablefaker YAML. It covers config keys, columns, foreign keys and distributions, `data: auto` inference, exports, and common mistakes to avoid.

To use it with Claude Code, copy the folder into your project's `.claude/skills/` folder, or into `~/.claude/skills/` to use it in every project:
```bash
mkdir -p .claude/skills && cp -r skills/tablefaker .claude/skills/
```
Then ask for data in plain words, for example: *"Create a tablefaker YAML with customers, orders and order items, seeded, with Zipf-distributed orders per customer."*

The skill isn't included in the npm package. Get it from this repo.

## 📝 Notes
- **Faker values.** `fake.*` uses the Faker method names and arguments (see [Built In Functions](BUILT_IN_FUNCTIONS.md)). The data behind it comes from @faker-js/faker, and the locale is set with `config.locale`.
- **Integral floats in mixed columns.** JavaScript has no separate `6.0`, so a float such as `6.0` in an untyped column of mixed values prints as `6`. Typed float columns print `6.0`.
- **Python subset.** The interpreter covers the expression and statement syntax used in YAML `data` blocks and `.py` plugins: functions, lambdas, comprehensions, function decorators, try/except, f-strings, and imports of the modules listed under Plugins. `class` definitions aren't supported. It can't import third-party Python packages such as pandas or numpy. Use a JS module or npm package for that kind of logic.
- **Async.** The LLM-backed functions (`generateSemanticView`, `generateModelMetrics`, `LLMClient.generate*`) return Promises.

## 🧪 Development
```bash
npm install
```
```bash
npm test
```
```bash
npm run typecheck
```
```bash
npm run build
```

## License
Apache-2.0

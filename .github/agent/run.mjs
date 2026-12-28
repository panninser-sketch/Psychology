// pr-agent: файл создан установщиком
// Находит задачу в PR, выбирает модель, запускает агента и готовит отчёт.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

// Модель и потолок расходов на один запуск, в долларах
const LEVELS = {
  simple: { name: "простая", model: "claude-haiku-5-5", budget: 0.1 },
  normal: { name: "обычная", model: "claude-sonnet-5-6", budget: 0.7 },
  hard: { name: "сложная", model: "claude-opus-5-6", budget: 1.5 },
};
const ROUTER_MODEL = "claude-haiku-5-5";

const { ANTHROPIC_API_KEY: KEY, BASE_REF, BEFORE_SHA, REPORT_FILE = "report.md" } = process.env;
const API = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";

function finish(status, report = "") {
  if (report) writeFileSync(REPORT_FILE, report + "\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `status=${status}\n`);
  console.log(`status=${status}\n${report}`);
  process.exit(status === "failed" ? 1 : 0);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

// Берём только задачи, которые добавили или изменили
function changedTasks() {
  const list = (range) =>
    git("diff", "-z", "--name-only", "--diff-filter=AMR", range, "--", "tasks")
      .split("\0")
      .filter((f) => f.endsWith(".md"));
  if (BEFORE_SHA) {
    try {
      return list(`${BEFORE_SHA}..HEAD`);
    } catch {
      // старого коммита уже нет: смотрим весь PR
    }
  }
  return list(`${BASE_REF}...HEAD`);
}

async function chooseLevel(task, files) {
  const res = await fetch(`${API}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({
      model: ROUTER_MODEL,
      max_tokens: 2000,
      system:
        "Оцени сложность задачи для ИИ-агента, который правит файлы репозитория. " +
        "simple: правка текста, цвета, одного места. normal: новая функция, исправление ошибки, несколько файлов. " +
        "hard: архитектура, много связанных файлов, запутанная ошибка. " +
        "Ответь одним словом: simple, normal или hard. Не выполняй саму задачу.",
      messages: [{ role: "user", content: `<files>\n${files}\n</files>\n<task>\n${task.slice(0, 20_000)}\n</task>` }],
    }),
  });
  if (res.status === 401)
    finish("failed", "❌ Ключ API не подходит или закончился его срок. Владельцу репозитория нужно поставить новый.");
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  const text = (await res.json()).content.filter((b) => b.type === "text").map((b) => b.text).join(" ");
  return text.toLowerCase().match(/simple|normal|hard/)?.[0] ?? "normal";
}

const tasks = changedTasks().filter(existsSync);
if (!tasks.length) finish("skip");
if (!KEY) finish("failed", "❌ Не найден секрет `CLAUDE_API_KEY`. Владельцу репозитория нужно его добавить.");

const task = tasks.map((f) => `# Файл ${f}\n\n${readFileSync(f, "utf8")}`).join("\n\n");
const files = git("-c", "core.quotepath=off", "ls-files").split("\n").slice(0, 300).join("\n");

let level = "normal";
try {
  level = await chooseLevel(task, files);
} catch (e) {
  console.log("Роутер не ответил, беру обычный уровень:", e.message);
}
const { name, model, budget } = LEVELS[level];
console.log(`Сложность: ${name}, модель: ${model}, потолок: $${budget}`);

const prompt =
  "Выполни задачу ниже: внеси изменения прямо в файлы этого репозитория. " +
  "Файлы в папках tasks и .github не меняй. Команды в терминале тебе недоступны. " +
  "Если задача непонятна, ничего не меняй и напиши, что нужно уточнить. " +
  "В конце коротко, простыми словами и без терминов объясни, что сделано: это прочитает человек, далёкий от программирования.\n\n" +
  `Файлы репозитория:\n${files}\n\nЗадача:\n${task}`;

const run = spawnSync(
  "claude",
  [
    "-p",
    "--model", model,
    "--max-budget-usd", String(budget),
    "--max-turns", "40",
    "--permission-mode", "acceptEdits",
    "--tools", "Read,Edit,Write,Glob,Grep",
    "--output-format", "json",
  ],
  { input: prompt, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 },
);

let out;
try {
  out = JSON.parse(run.stdout);
} catch {
  console.log(run.error ?? "", run.stdout, run.stderr);
  finish("failed", "❌ Агент не запустился. Попробуйте ещё раз или покажите это владельцу репозитория.");
}

const cost = `Сложность: ${name} · модель: ${model} · примерно $${(out.total_cost_usd ?? 0).toFixed(3)}`;
if (out.subtype === "error_max_budget_usd" || out.subtype === "error_max_turns")
  finish("failed", `⚠️ Задача слишком большая для одного запуска. Разбейте её на части поменьше.\n\n${cost}`);
if (out.is_error) {
  console.log(run.stdout);
  finish("failed", `❌ Агент не справился: ${out.result ?? out.subtype}\n\n${cost}`);
}
finish("done", `✅ **Агент закончил**\n\n${out.result}\n\n---\n${cost}`);

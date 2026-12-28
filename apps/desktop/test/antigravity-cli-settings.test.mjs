import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const read = (relative) => readFile(join(root, relative), "utf8");

test("settings exposes the CLI delegation panel and wires the generic backend API", async () => {
  const page = await read("apps/desktop/src/components/settings/CliDelegationPage.tsx");
  assert.match(page, /cliBackendsStatus/);
  assert.match(page, /cliBackendsSave/);
  assert.match(page, /cliDelegationRun/);
  assert.match(page, /allowedModels/);
  assert.match(page, /allowedThinkingLevels/);

  const search = await read("apps/desktop/src/lib/settings-search.ts");
  assert.match(search, /id: "cliDelegation"/);
  assert.match(search, /settings\.nav\.cliDelegation/);

  const settingsPage = await read("apps/desktop/src/features/settings/SettingsPage.tsx");
  assert.match(settingsPage, /CliDelegationPage/);
  assert.match(settingsPage, /cliDelegation: <IconTerminal/);

  const api = await read("apps/desktop/src/lib/api.ts");
  assert.match(api, /cliBackendsStatus/);
  assert.match(api, /cliDelegationRun/);
});

test("model configuration still feeds MoA options from the Antigravity CLI backend", async () => {
  const page = await read("apps/desktop/src/components/settings/ModelConfigPage.tsx");
  assert.match(page, /ANTIGRAVITY_CLI_PROVIDER_ID/);
  assert.match(page, /cliBackendsStatus/);
  assert.doesNotMatch(page, /AntigravityCliSettingsCard/);

  const view = await read("apps/desktop/src/components/settings/MoaSettingsDialogView.tsx");
  assert.match(view, /isAntigravityCliOptionId/);
  assert.match(view, /primaryModelOptions/);
  assert.match(view, /addRoute\(current, selectedGroup\.id, defaultRoute\)/);
});

test("every locale defines the CLI delegation copy", async () => {
  const locales = ["de", "en", "es", "fr", "ko", "pt-BR", "tr", "zh-CN", "zh-TW"];
  for (const locale of locales) {
    const source = await read(`packages/i18n/src/locales/${locale}/index.ts`);
    assert.ok(source.includes("cliDelegationTitle"), `${locale} missing cliDelegationTitle`);
    assert.ok(source.includes("cliDelegation: {"), `${locale} missing cliDelegation block`);
    assert.ok(source.includes("delegateTitle"), `${locale} missing delegateTitle`);
    assert.ok(source.includes("cliDelegation:"), `${locale} missing nav cliDelegation`);
  }
});

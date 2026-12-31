import { describe, expect, it, vi } from "vitest";
import type { McodeProviderView } from "../../src/provider/contract.js";
import { TuiProviderEditor } from "../../src/tui/features/provider/editor.js";
import { stripAnsi } from "../../src/tui/rendering/text.js";

const provider: McodeProviderView = {
  providerId: "custom_provider:work",
  name: "Work",
  kind: "custom",
  active: true,
  enabled: true,
  readOnly: false,
  hasApiKey: true,
  baseUrl: "https://models.example/v1",
  apiFormat: "openai-completions",
  configRevision: "rev-1",
  models: [{ modelId: "chat", selected: true }, { modelId: "reasoner" }],
};
function setup(onSave = vi.fn(async () => ({ success: true })), models = provider.models) {
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  const editor = new TuiProviderEditor({
    provider: { ...provider, models },
    onSave,
    onSaved,
    onCancel,
    requestRender: vi.fn(),
  });
  const save = () => {
    for (let i = 0; i < 6; i++) editor.handleInput("\u001b[B");
    editor.handleInput("\r");
  };
  const edit = (field: string, value: string) => {
    for (let i = 0; i < 7 && !screen().includes(`→ ${field}:`); i++)
      editor.handleInput("\u001b[B");
    editor.handleInput("\r");
    editor.handleInput("\u0001");
    editor.handleInput("\u000b");
    if (value) editor.handleInput(value);
    editor.handleInput("\r");
  };
  const screen = () => stripAnsi(editor.render(200).join("\n"));
  const submit = () => {
    for (let i = 0; i < 7 && !screen().includes("→ Test and save"); i++)
      editor.handleInput("\u001b[B");
    editor.handleInput("\r");
  };
  return { edit, screen, submit, editor, onSave, onSaved, onCancel, save };
}

describe("TuiProviderEditor", () => {
  it("omits unchanged credentials and models from the revision-checked update", async () => {
    const { save, onSave } = setup();
    save();
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      providerId: provider.providerId,
      expectedRevision: "rev-1",
      name: "Work",
      baseUrl: provider.baseUrl,
      apiFormat: "openai-completions",
      modelId: "chat",
      saveAndUse: false,
    });
  });

  it("retains the draft on test failure and redacts the replacement Key from errors", async () => {
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        status: { lastErrorMessage: "Rejected new-secret" },
      })
      .mockResolvedValueOnce({ success: true });
    const h = setup(onSave);
    h.editor.handleInput("\r");
    h.editor.handleInput("new-secret");
    h.editor.handleInput("\r");
    h.save();
    await vi.waitFor(() =>
      expect(stripAnsi(h.editor.render(200).join("\n"))).toContain(
        "Changes were not saved",
      ),
    );
    expect(h.onSaved).not.toHaveBeenCalled();
    expect(stripAnsi(h.editor.render(200).join("\n"))).not.toContain(
      "new-secret",
    );
    h.editor.handleInput("\r");
    await vi.waitFor(() => expect(h.onSaved).toHaveBeenCalledWith(true));
    expect(onSave.mock.calls[1]?.[0]).toEqual(onSave.mock.calls[0]?.[0]);
  });

  it("cancels a replacement without saving it", () => {
    const h = setup();
    h.editor.handleInput("\r");
    h.editor.handleInput("discarded-key");
    h.editor.handleInput("\u001b");
    h.editor.handleInput("\u001b");
    expect(h.onCancel).toHaveBeenCalledOnce();
    expect(h.onSave).not.toHaveBeenCalled();
    expect(stripAnsi(h.editor.render(100).join("\n"))).not.toContain(
      "discarded-key",
    );
  });

  it("validates the URL and persists an explicitly edited model list", async () => {
    const h = setup();
    h.editor.handleInput("\u001b[B");
    h.editor.handleInput("\r");
    h.editor.handleInput("\u0001");
    h.editor.handleInput("\u000b");
    h.editor.handleInput("ftp://invalid");
    h.editor.handleInput("\r");
    expect(stripAnsi(h.editor.render(120).join("\n"))).toContain(
      "Base URL must use http or https",
    );
    h.editor.handleInput("\u001b");
    h.editor.handleInput("\u001b[B");
    h.editor.handleInput("\r");
    h.editor.handleInput("\u0001");
    h.editor.handleInput("\u000b");
    h.editor.handleInput("chat, new-model, new-model");
    h.editor.handleInput("\r");
    h.submit();
    await vi.waitFor(() => expect(h.onSave).toHaveBeenCalledOnce());
    expect(h.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        models: [{ modelId: "chat" }, { modelId: "new-model" }],
        baseUrl: provider.baseUrl,
      }),
    );
  });

  it("applies edited effort levels and the default to every model", async () => {
    const h = setup();
    h.edit("Default effort", "high");
    expect(h.screen()).toContain("Set the effort levels first");
    h.editor.handleInput("\u001b");
    h.edit("Effort levels", "high, low, low, xhigh");
    expect(h.screen()).toContain("Effort levels: low, high, xhigh");
    h.edit("Default effort", "max");
    expect(h.screen()).toContain("must be one of: low, high, xhigh");
    h.editor.handleInput("\u001b");
    h.edit("Default effort", "xhigh");
    h.submit();
    await vi.waitFor(() => expect(h.onSave).toHaveBeenCalledOnce());
    const effort = { effortOptions: ["low", "high", "xhigh"], defaultEffort: "xhigh" };
    expect(h.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        models: [
          { modelId: "chat", ...effort },
          { modelId: "reasoner", ...effort },
        ],
      }),
    );
  });

  it("clears shared levels but keeps differing levels when left empty", async () => {
    const shared = setup(undefined, [
      { modelId: "chat", effortOptions: ["low", "high"], defaultEffort: "high" },
    ]);
    shared.edit("Effort levels", "");
    shared.submit();
    await vi.waitFor(() => expect(shared.onSave).toHaveBeenCalledOnce());
    expect(shared.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ models: [{ modelId: "chat", effortOptions: [] }] }),
    );

    const mixed = setup(undefined, [
      { modelId: "chat" },
      { modelId: "reasoner", effortOptions: ["low", "high"] },
    ]);
    expect(mixed.screen()).toContain("Effort levels: Varies by model");
    mixed.edit("Effort levels", "");
    mixed.submit();
    await vi.waitFor(() => expect(mixed.onSave).toHaveBeenCalledOnce());
    expect(mixed.onSave.mock.calls[0]?.[0]).not.toHaveProperty("models");
  });

  it("does not reopen a disposed editor after a pending save", async () => {
    let resolve!: (result: { success: boolean }) => void;
    const h = setup(
      vi.fn(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      ),
    );
    h.save();
    h.editor.dispose();
    resolve({ success: true });
    await Promise.resolve();
    expect(h.onSaved).not.toHaveBeenCalled();
  });
});

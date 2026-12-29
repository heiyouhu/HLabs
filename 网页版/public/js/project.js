// Projects supply instructions. Keep legacy document IDs only for round-trip compatibility.
(function () {
  'use strict';

  // Mirrors MAX_CUSTOM_INSTRUCTIONS_CHARS on the server (utils/validation.ts):
  // the project section travels in the same `personalization` envelope as the
  // global custom instructions, so it must fit the same budget.
  const MAX_PROJECT_NAME_CHARS = 80;
  const MAX_PROJECT_INSTRUCTIONS_CHARS = 10_000;
  const MAX_PROJECT_DOCS = 50;

  /** Collapse whitespace and clamp; non-strings become ''. */
  function cleanName(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, MAX_PROJECT_NAME_CHARS);
  }

  /** Trim and clamp free-form instructions; keeps internal newlines. */
  function cleanInstructions(value) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS);
  }

  /** Deduplicate, drop empties, clamp the count. Order is preserved. */
  function cleanDocIds(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of value) {
      if (typeof raw !== 'string') continue;
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_PROJECT_DOCS) break;
    }
    return out;
  }

  /**
   * The user-editable shape of a project, normalized for storage.
   * `name` may legitimately be '' — the caller decides the fallback label so
   * this stays free of i18n.
   */
  function normalizeDraft(draft) {
    return {
      name: cleanName(draft?.name),
      instructions: cleanInstructions(draft?.instructions),
      kbDocIds: cleanDocIds(draft?.kbDocIds),
    };
  }

  /**
   * The system-prompt section for a project, or '' when the project has no
   * instructions (or there is no project at all).
   */
  function instructionsFor(project) {
    return cleanInstructions(project?.instructions);
  }

  /** True when a project carries standing context of its own. */
  function hasContext(project) {
    if (!project) return false;
    return Boolean(cleanInstructions(project.instructions));
  }

  window.HLabsProject = {
    MAX_PROJECT_NAME_CHARS,
    MAX_PROJECT_INSTRUCTIONS_CHARS,
    MAX_PROJECT_DOCS,
    cleanName,
    cleanInstructions,
    cleanDocIds,
    normalizeDraft,
    instructionsFor,
    hasContext,
  };
})();

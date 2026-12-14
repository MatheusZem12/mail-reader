// Automation rules ("cleaners"), in automation-rules.json. Each rule holds one
// or more senders and, when run, moves to the trash every inbox e-mail RECEIVED
// from them. Only local metadata lives here — running a rule reuses the search
// and the deletion that already exist.

const { readJson, writeJson } = require('./files');

// Equal names make it impossible to tell two rules apart in the list (and in
// "run all"). Compared ignoring case, accents and surrounding spaces.
function normalizeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

const FIELDS = ['id', 'name', 'query', 'enabled', 'createdAt', 'lastRunAt', 'lastRunCount'];

function pick(rule) {
  const clean = {};
  for (const field of FIELDS) {
    if (rule[field] !== undefined) clean[field] = rule[field];
  }
  if (clean.name != null) clean.name = String(clean.name).trim().slice(0, 120);
  if (clean.query != null) clean.query = String(clean.query).trim().slice(0, 2000);
  if (clean.enabled != null) clean.enabled = Boolean(clean.enabled);
  return clean;
}

function createAutomationStore({ filePath }) {
  function getRules() {
    const data = readJson(filePath, []);
    return Array.isArray(data) ? data : [];
  }

  function saveRules(rules) {
    writeJson(filePath, rules);
    return rules;
  }

  return {
    getRules,

    // Creates (unknown id) or updates (known id); returns the whole list.
    saveRule(input) {
      const rule = pick(input || {});
      if (!rule.id) throw new Error('The automation has no id.');
      const rules = getRules();
      const index = rules.findIndex((r) => r.id === rule.id);

      // Only validated when the name is part of the write — partial updates
      // (enabled, lastRunAt) don't send it.
      if (rule.name != null) {
        if (!rule.name) throw new Error('The automation needs a name.');
        const target = normalizeName(rule.name);
        const clash = rules.some((r, i) => i !== index && normalizeName(r.name) === target);
        if (clash) throw new Error(`An automation named "${rule.name}" already exists.`);
      }

      if (index === -1) {
        if (!rule.name || !rule.query) throw new Error('Fill in the name and the senders.');
        rules.push({ ...rule, createdAt: rule.createdAt || Date.now() });
      } else {
        rules[index] = { ...rules[index], ...rule };
      }
      return saveRules(rules);
    },

    deleteRule(id) {
      return saveRules(getRules().filter((r) => r.id !== id));
    },
  };
}

module.exports = { createAutomationStore, normalizeName };

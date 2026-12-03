// Hub profileKey and its existing reasoningPreference API own semantics.
// These tables preserve Hermes' historical selector ids, not new model capabilities.
const ids = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const names = { none: 'Off', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Xhigh', max: 'Max', enabled: 'Enabled', dynamic: 'Dynamic' }
const keyFor = mode => mode === 'none' ? 'off' : mode === 'enabled' ? 'high' : mode === 'dynamic' ? 'xhigh' : mode
const legacyThinking = {
  'deepseek-v4': { low: 'none', medium: 'high', high: 'max' },
  'glm-5.2': { low: 'none', medium: 'high', high: 'max' },
  'glm-5.3': { low: 'low', medium: 'high', high: 'max' },
  'glm-5': { low: 'none', medium: 'enabled', high: 'enabled' },
  'glm-5-turbo': { low: 'none', medium: 'enabled', high: 'enabled' },
}

/** Use the Hub's declared DS/GLM profile with its existing literal preference API; never infer a family from a public alias. */
export function hubModelReasoning(model) {
  const legacy = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts.filter(mode => typeof mode === 'string' && Object.hasOwn(names, mode)) : []
  const semantic = legacy.length === 3 && ['low', 'medium', 'high'].every(mode => legacy.includes(mode)) && typeof model.profileKey === 'string' && Object.hasOwn(legacyThinking, model.profileKey)
    ? legacyThinking[model.profileKey] : undefined
  if (semantic) {
    const efforts = { ...semantic }
    if (model.profileKey === 'deepseek-v4') efforts.minimal = 'low' // low is occupied by the historical off setting.
    if (Object.values(efforts).includes('none')) efforts.off = 'none'
    if (Object.values(efforts).includes('max')) efforts.max = 'max'
    return result(efforts, Object.fromEntries(Object.entries(efforts).map(([id, mode]) => [id, names[mode]])), 'reasoningPreference')
  }
  const efforts = {}, labels = {}
  for (const mode of legacy) {
    const id = keyFor(mode)
    if (!ids.includes(id)) continue
    efforts[id] = mode
    labels[id] = names[mode]
  }
  return result(efforts, labels, 'reasoning_effort')
}

function result(efforts, labels, parameter) {
  if (!Object.keys(efforts).some(id => id !== 'off')) return { reasoningEfforts: false }
  return { reasoningEfforts: efforts, metadata: {
    'writerx.reasoning.parameter': parameter,
    ...Object.fromEntries(Object.entries(labels).map(([id, name]) => [`writerx.reasoning.label.${id}`, name])),
  } }
}

import type { Locale } from './locale.ts'

/** Every user-facing sentence, in English and Spanish. Keys are English identifiers. */
const EN = {
  usage: [
    'Usage: orca-sonar <command> [options]',
    '',
    'Commands:',
    '  install            Create the index folder for this workspace',
    '  index              Bring the index up to date',
    '  status             Show what the index holds, without changing it',
    '  prune              Delete the indexes of workspaces that no longer exist',
    '  agents install     Teach Claude Code and Codex to use Sonar (skill and search hint)',
    '  agents remove      Take that out again',
    '  usage              Show how agents used Sonar in the last 30 days',
    '  find <words...>    Find lines that contain every word',
    '  symbol <name>      Find declarations with this exact name',
    '',
    'Options:',
    '  --root <path>      Workspace to use (default: current folder)',
    '  --limit <n>        Maximum results (default: 20)',
    '  --json             Print machine-readable output',
    '  --warmup           For index: skip when the owner switched the warm-up off',
    '  --background       For index: skip when another process is updating the index',
    '                     or agents are switched off',
    '  --stdin            For status: read one workspace root per line from stdin;',
    '                     for prune: read the index paths of live workspaces',
    '  -h, --help         Show this help'
  ].join('\n'),
  unknownCommand: 'Unknown command "{command}". Run with --help to see the commands.',
  unknownOption: 'Unknown option "{option}".',
  invalidLimit: '--limit must be a positive whole number.',
  queryRequired: 'Give at least one word to search for.',
  agentsAction: 'Use "agents install" or "agents remove".',
  noMatches: 'No matches for "{query}".',
  installed: 'Index ready at {path}',
  indexed: 'Indexed {indexed} files, {unchanged} unchanged, {removed} removed.',
  status:
    'Index for {root}: {files} files, {symbols} symbols, last indexed {lastIndexedAt}, {size} bytes at {path}',
  statusMissing: 'No index yet for {root}. Run "orca-sonar index" to build it.',
  neverIndexed: 'unknown',
  pruned: 'Indexes removed for workspaces that no longer exist: {count} ({size} bytes).',
  prunedNone: 'No index to remove: every indexed workspace still exists.',
  hookStatus: 'orca-sonar: checking whether Sonar can answer this search',
  agentsRoot: '{agent} at {root}: {outcome}',
  agentsNone: 'No Claude Code or Codex configuration was found on this computer.',
  outcomeInstalled: 'installed',
  outcomeRemoved: 'removed',
  outcomeUnchanged: 'unchanged',
  outcomeSkipped: 'skipped ({reason})',
  usageSummary:
    '{queries} queries in the last 30 days ({find} find, {symbol} symbol), {results} results, {averageMs} ms on average. Estimated saving versus grep: {savedTokens} tokens ({savedBytes} bytes).',
  agentsOff:
    'Sonar is turned off for agents in Orca (Settings, Plugins, Sonar). Search with rg or grep instead.',
  warmupSkipped: 'Warm-up skipped: it is switched off in Sonar settings.',
  noIndexYet:
    'No index yet for this workspace: the files were searched directly, and the index is being built in the background.',
  mayMissChanges:
    '{unchecked} files changed since the index was last updated were not searched, so these results may miss matches in them. The index is updating in the background.',
  backgroundSkipped: 'Background update skipped ({reason}).',
  fts5Missing: 'This Node.js build has no SQLite FTS5 support. Use Node.js 24 or newer.',
  failed: 'Sonar failed: {message}'
} as const

export type MessageKey = keyof typeof EN

const ES: Record<MessageKey, string> = {
  usage: [
    'Uso: orca-sonar <comando> [opciones]',
    '',
    'Comandos:',
    '  install            Crea la carpeta de índice de este espacio de trabajo',
    '  index              Actualiza el índice',
    '  status             Muestra qué contiene el índice, sin modificarlo',
    '  prune              Borra los índices de espacios de trabajo que ya no existen',
    '  agents install     Enseña a Claude Code y Codex a usar Sonar (skill y sugerencia de búsqueda)',
    '  agents remove      Lo retira de nuevo',
    '  usage              Muestra cómo usaron Sonar los agentes en los últimos 30 días',
    '  find <palabras...> Busca líneas que contengan todas las palabras',
    '  symbol <nombre>    Busca declaraciones con este nombre exacto',
    '',
    'Opciones:',
    '  --root <ruta>      Espacio de trabajo a usar (por defecto: carpeta actual)',
    '  --limit <n>        Máximo de resultados (por defecto: 20)',
    '  --json             Muestra salida legible por máquinas',
    '  --warmup           Para index: no hace nada si el precalentamiento está desactivado',
    '  --background       Para index: no hace nada si otro proceso actualiza el índice',
    '                     o los agentes están desactivados',
    '  --stdin            Para status: lee una raíz por línea desde la entrada estándar;',
    '                     para prune: lee las rutas de los índices vigentes',
    '  -h, --help         Muestra esta ayuda'
  ].join('\n'),
  unknownCommand: 'Comando desconocido "{command}". Usa --help para ver los comandos.',
  unknownOption: 'Opción desconocida "{option}".',
  invalidLimit: '--limit debe ser un número entero positivo.',
  queryRequired: 'Indica al menos una palabra para buscar.',
  agentsAction: 'Usa "agents install" o "agents remove".',
  noMatches: 'Ninguna coincidencia para "{query}".',
  installed: 'Índice listo en {path}',
  indexed: 'Archivos indexados: {indexed}, sin cambios: {unchanged}, eliminados: {removed}.',
  status:
    'Índice de {root}: {files} archivos, {symbols} símbolos, última indexación {lastIndexedAt}, {size} bytes en {path}',
  statusMissing: 'Aún no hay índice para {root}. Ejecuta "orca-sonar index" para crearlo.',
  neverIndexed: 'desconocida',
  pruned: 'Índices eliminados de espacios de trabajo que ya no existen: {count} ({size} bytes).',
  prunedNone:
    'Ningún índice por eliminar: todos los espacios de trabajo indexados siguen existiendo.',
  hookStatus: 'orca-sonar: Sonar revisa si puede responder esta búsqueda',
  agentsRoot: '{agent} en {root}: {outcome}',
  agentsNone: 'No se encontró configuración de Claude Code ni de Codex en este equipo.',
  outcomeInstalled: 'instalado',
  outcomeRemoved: 'retirado',
  outcomeUnchanged: 'sin cambios',
  outcomeSkipped: 'omitido ({reason})',
  usageSummary:
    '{queries} consultas en los últimos 30 días ({find} find, {symbol} symbol), {results} resultados, {averageMs} ms en promedio. Ahorro estimado frente a grep: {savedTokens} tokens ({savedBytes} bytes).',
  agentsOff:
    'Sonar está desactivado para los agentes en Orca (Ajustes, Plugins, Sonar). Busca con rg o grep.',
  warmupSkipped: 'Precalentamiento omitido: está desactivado en los ajustes de Sonar.',
  noIndexYet:
    'Este espacio de trabajo aún no tiene índice: se buscó directamente en los archivos, y el índice se está creando en segundo plano.',
  mayMissChanges:
    'No se buscó en {unchecked} archivos que cambiaron desde la última actualización del índice, así que estos resultados pueden no incluir coincidencias en ellos. El índice se está actualizando en segundo plano.',
  backgroundSkipped: 'Actualización en segundo plano omitida ({reason}).',
  fts5Missing: 'Esta versión de Node.js no incluye SQLite FTS5. Usa Node.js 24 o más reciente.',
  failed: 'Sonar falló: {message}'
}

const CATALOGS: Readonly<Record<Locale, Record<MessageKey, string>>> = { en: EN, es: ES }

export const MESSAGE_KEYS: readonly MessageKey[] = Object.keys(EN) as MessageKey[]

export type MessageValues = Readonly<Record<string, string | number>>

/** Fills `{name}` placeholders. A placeholder without a value is left visible. */
export function translate(locale: Locale, key: MessageKey, values: MessageValues = {}): string {
  return CATALOGS[locale][key].replace(/\{(\w+)\}/g, (placeholder: string, name: string) => {
    const value = values[name]
    return value === undefined ? placeholder : String(value)
  })
}

// ARCH-CICD-01 Phase 1: node:test reporter that writes one JSON line per finished test or suite, for check-test-results.cjs.
// Used next to the normal spec reporter: --test-reporter=spec --test-reporter-destination=stdout
//   --test-reporter=./.github/ci/node-test-json-reporter.mjs --test-reporter-destination=<file>.jsonl
export default async function* jsonLines(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data;
    yield JSON.stringify({
      outcome: event.type === 'test:pass' ? 'pass' : 'fail',
      kind: d.details && d.details.type ? d.details.type : 'test',
      name: d.name,
      nesting: d.nesting,
      file: d.file || null,
      skip: d.skip !== undefined && d.skip !== false,
      todo: d.todo !== undefined && d.todo !== false,
      error: event.type === 'test:fail' && d.details && d.details.error ? String(d.details.error.message || d.details.error).slice(0, 300) : undefined,
    }) + '\n';
  }
}

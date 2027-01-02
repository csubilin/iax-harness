/** A deterministic Civil measurement for the shared algorithm replay. */
export const name = 'iax-shared-algorithm-fixture'
export const inject = ['iaxAlgorithms']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Session profile scope. */
export function apply(ctx) {
  ctx.effect(() => ctx.iaxAlgorithms.register('iac', {
    search: async () => ({ total: 1, entries: [{ id: 'iac.fixture.pipe.measure' }] }),
    describe: async () => ({ id: 'iac.fixture.pipe.measure' }),
    run: async ({ id }) => ({
      ok: true,
      corpus: {
        schema: 'iax.model-corpus/1', source: { kind: 'algorithm', id },
        summary: 'Local measurement completed.', metrics: { length_m: 12.5 },
      },
    }),
  }))
}

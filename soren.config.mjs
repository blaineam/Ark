// The Ark toolchain's own QA: Hank (Rust), Soren, Hopps, Knox, Levi and Rocket (Node).
export default {
  name: 'Ark',
  suites: {
    hank: { type: 'cargo', cwd: 'hank', lease: 'build', description: 'Hank: arms, scheduler, shots engine, guards, cluster, runner', tags: ['regression'] },
    soren: { type: 'cmd', cmd: 'npm', args: ['test'], cwd: 'soren', description: 'Soren runner, hank/serve, leases, history, nas, vm', tags: ['regression'] },
    hopps: { type: 'cmd', cmd: 'npm', args: ['test'], cwd: 'hopps', description: 'Hopps dashboard libraries', tags: ['regression'] },
    knox: { type: 'cmd', cmd: 'npm', args: ['test'], cwd: 'knox', description: 'Knox security profiles and AI plumbing', tags: ['regression'] },
    levi: { type: 'cmd', cmd: 'npm', args: ['test'], cwd: 'levi', description: 'Levi localization lint, store, security', tags: ['regression'] },
    rocket: { type: 'cmd', cmd: 'node', args: ['test-ai.mjs'], cwd: 'rocket', description: 'Rocket AI plumbing', tags: ['regression'] },
    millersuite: { type: 'cmd', cmd: 'swift', args: ['test'], cwd: 'MillerSuite', lease: 'build', description: 'MillerSuite: entitlement, JWS verification, merge/share logic', tags: ['regression'] },
  },
  release: { requireGreen: ['hank', 'soren'] },
};

# Engine implementations

- Treat SQLite as the reference implementation of the programming model in [ENGINE.md](ENGINE.md). Favor clear, correct behavior that other engines can test against. Keep production throughput optimizations in the production engine, even when SQLite could run the same query faster with a specialized path.

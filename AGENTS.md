# RideOS engineering rules

- Use the newest mutually compatible stable LTS versions. Check official support windows and package tags before upgrades. For tools without LTS use stable releases only. Commit lockfiles, document exceptions and test upgrades together.
- Maintain a single .NET modular monolith. Domain has no dependencies, Application references Domain, Infrastructure implements application ports, Api wires the host. Organize by feature within each project. Keep endpoints thin and use async I/O, cancellation, validation and Problem Details. Introduce persistence with migrations and integration tests when needed.
- Use standalone strict Angular components, OnPush, signals for state and computed for derived values. Prefer typed bindings, native controls and accessible reduced motion. Use RxJS for asynchronous streams where appropriate. Keep pure workout logic independent of Angular, Capacitor and BLE.
- Document changes in the in-app release notes and roadmap. Keep hardware status honest. Test deterministic timing and missing sensor data. Never commit credentials or personal ride data.
- Before handoff run dotnet build -c Release and npm ci, npm test, npm run build in src/client (dotnet runs at repository root). Sync Android after web changes. Update the README handoff log.

- Use Flyway exclusively for PostgreSQL migrations. Add immutable versioned SQL to db/migrations. Never use EF Core migrations, EnsureCreated or runtime schema changes. Validate against a disposable database before deploying. Keep migration credentials outside the API.
- Preserve millisecond offsets and packet order. One-second data must distinguish silence from measured zero. Never backfill real sensor gaps with simulator data.

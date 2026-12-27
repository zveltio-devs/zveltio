# Chapter 1 — Platform

What Zveltio is, how the pieces fit, and everything that is not specific to one
package: installing it, configuring it, isolating tenants, securing it, running
it, and working on it.

| Document | Read it when |
|---|---|
| [overview.md](overview.md) | You want the product in one page — what it is and who it is for |
| [quick-start.md](quick-start.md) | You want something running: from nothing to a page with accounts, in ten minutes |
| [coming-from-supabase.md](coming-from-supabase.md) | You know Supabase, or have a project there to bring over |
| [architecture.md](architecture.md) | You need the system shape: processes, data flow, request lifecycle |
| [installation.md](installation.md) | You are setting up a machine, for development or production |
| [configuration.md](configuration.md) | You need the environment-variable reference |
| [multi-tenancy.md](multi-tenancy.md) | You touch anything that reads or writes tenant data. **Mandatory before tenancy work** |
| [tenant-isolation.md](tenant-isolation.md) | You want to know which ways into tenant data are proved isolated, and by which test |
| [security.md](security.md) | You are hardening a deployment, or auditing the system |
| [operations.md](operations.md) | You run it: deploy, scale, monitor, degrade gracefully |
| [disaster-recovery.md](disaster-recovery.md) | Backups, restores, and the drills that prove them |
| [deployment-k8s.md](deployment-k8s.md) | You deploy on Kubernetes with the Helm chart |
| [development.md](development.md) | You are contributing code — workflow, tests, quality gates, conventions |
| [troubleshooting.md](troubleshooting.md) | Something is broken and you want the common causes first |

Reference material also in this chapter: [benchmarks](benchmarks.md),
[versioning](versioning.md), [HTTP API compatibility](api-compatibility.md), [horizontal scaling](horizontal-scaling.md),
[graceful degradation](degradation.md), [monitoring](monitoring.md),
[deployment](deployment.md), [Runtime support (Bun only)](nodejs-fallback.md).

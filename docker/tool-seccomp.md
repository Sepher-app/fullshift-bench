# The tool's seccomp profile

`docker/tool-seccomp.json` is Docker's own default seccomp profile with one
block added. Only the container in which the tool runs gets it.

## Where it comes from

- Source: https://github.com/moby/profiles, file `seccomp/default.json`
- Exact version: tag `seccomp/v0.3.0`
- Commit the tag points at: `4b8214fc4971e06172938a1f1554ccff6647ee80`
- Download: https://raw.githubusercontent.com/moby/profiles/seccomp/v0.3.0/seccomp/default.json
- sha256 of the original file as downloaded (LF line endings, no byte order mark):
  `6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6`

The test `test/tool-seccomp.test.mjs` cuts the added block out of
`tool-seccomp.json` and checks that the rest hashes to the value above.

## What was added

One rule, put just before Docker's `clone3` rule:

```json
{"names": ["clone","clone3","unshare","setns","mount","umount2","pivot_root"], "action": "SCMP_ACT_ALLOW"}
```

Why: goal 7d, the founder's decision of 23 December 2026. Every tool may
build walls of its own inside the closed box (for example with bubblewrap),
and that needs these seven calls. Nothing else in the profile changed.

## The clone3 choice

Docker's profile has a rule that answers `clone3` with ENOSYS (error 38) for
a container without CAP_SYS_ADMIN, which is our case. We checked what happens
when two rules for one call disagree:

- runc reads the rules in order and adds each one to libseccomp
  ([runc seccomp_linux.go, v1.2.5](https://github.com/opencontainers/runc/blob/v1.2.5/libcontainer/seccomp/seccomp_linux.go#L265-L295)).
- libseccomp `db_rule_add`, when the call already has a rule with no argument
  checks, drops the new one and keeps the existing one
  ([libseccomp db.c, v2.5.5, lines 2102-2124](https://github.com/seccomp/libseccomp/blob/v2.5.5/src/db.c#L2102-L2124)).
  It does not fail, and the first rule added wins.

So order decides. The added block sits before the ENOSYS rule, so ALLOW holds
for `clone3`, and the container still starts. The ENOSYS rule stays in the
file unchanged, because the original text must not change. If a future runc
or libseccomp changes this, the Docker test (`npm run test:docker`) shows it.
Programs that get ENOSYS for `clone3` fall back to `clone`, which is also
allowed, so even then bubblewrap would work.

## How to update

1. Pick a newer tag (`git ls-remote --tags https://github.com/moby/profiles`).
2. Download `seccomp/default.json` at that tag, never write it from memory.
3. Put the same block just before the `clone3` ENOSYS rule, change nothing else.
4. Write the new tag, commit and sha256 here, and run `node --test test/tool-seccomp.test.mjs`.

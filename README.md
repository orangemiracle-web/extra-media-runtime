# Extra Media Runtime

Browser media runtime and voice gateway modifications for WebSpeak. Both targets use upstream WebSpeak v0.3.3, commit `9a12e2ee7b2033118aaf1f3495a3d890f679a6ad`. The [pin](UPSTREAM) identifies the official repository, tag and commit. The browser implementation and patches are recovered from the accepted 0.3.0-account-v3.lab.1 source archive (SHA-256 `e15a6a93f6df8f0e902e057963a67c31cde9504f28fe105b3092440be87809a3`). The four original patches implement embedded sessions, account join, live noise controls and receive mixing. Two additional patches reset audio observations between sessions and bound WebRTC negotiation before fallback.

## Build and test

Use Linux, Node 24, npm, Git, GNU tar/coreutils, patch and curl. Run from this directory:

```sh
npm run bootstrap
npm run build:runtime
npm test
npm run build:gateway
```

The bootstrap verifies upstream source hashes and uses the upstream lockfiles. The browser build writes static files to `dist/`, with a downloadable corresponding source archive and license notices. Source packaging uses a committed clean tree. [Dependency source pins](third_party/git-sources) and [checksums](third_party/SHA256SUMS) allow rebuilding the included third-party source bundle. Cached source tarballs can be supplied in `third_party/sources/` for an offline build. See the [notices](third_party/README.md).

The gateway build applies [the no-redial patch](gateway/webspeak-0.3.3-relay-noredial.patch) and the [mapped ICE](gateway/webspeak-0.3.3-mapped-ice.patch) and [native channel observation](gateway/webspeak-0.3.3-native-observation.patch) patches to the separately verified upstream server sources and compiles to `.build/gateway/dist/`. Set `WEBSPEAK_RELAY_AUTO_RECONNECT=false` on the dedicated voice relay to disable automatic redials. The unset value preserves upstream behavior. Neither build starts a server.

For the native gateway integration suite, run `npm run gateway:native` and then `npm run test:gateway` after the gateway build. The locked Opus dependency uses a platform-specific binary. Building it from source requires Python, Make, a C++ toolchain and Node headers. Compile and test in the same Linux environment. The suite uses a fake TeamSpeak transport.

## Protocol and licensing

The accepted Protocol v3 TypeScript sources live in [protocol](protocol). Consumers pin a commit and verify the parent, wire and type files. The v3 bridge preserves its existing v1/v2 negotiation paths. Runtime configuration uses an exact HTTPS parent origin. The sample uses a reserved domain.

WebSpeak and this corresponding-source distribution retain [AGPL-3.0-only](LICENSE). Third-party components retain their respective notices. The private application backend, site credentials and operational records are maintained separately.

# Runtime repository

Use Node 24 and the exact WebSpeak source pin in UPSTREAM. Preserve upstream copyright and third-party notices. Change the versioned patches or Runtime source, never generated .build files. Keep browser and gateway builds independently runnable. Protocol changes require coordination with consumers and compatibility tests. Test with synthetic transports locally. Keep site configuration, identities, private endpoints, credentials, databases, logs and build outputs outside Git. Do not deploy or publish a release as part of a local build.

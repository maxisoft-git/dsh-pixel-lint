# Security policy

## Reporting a vulnerability

Report privately through GitHub Security Advisories on
<https://github.com/maxisoft-git/dsh-pixel-lint/security/advisories/new> — do not open a public issue
for a vulnerability. Please include the plugin version, your DSH version, the steps to
reproduce, and what an attacker gains.

Expect an acknowledgement within 7 days. A confirmed vulnerability is fixed in a patch
release and described in `CHANGELOG.md`; reporters are credited unless they ask not to be.

## Supported versions

The latest published version receives security fixes. Older versions are not patched.

## Data, network and permissions

The per-plugin report — what the plugin reads, what leaves the machine, which hosts it
contacts, and which DSH services and filesystem paths it uses — is in
[`SECURITY-AUDIT.md`](SECURITY-AUDIT.md). It records the audit performed before the first
public release, its findings and their fixes.

## Scope

The plugin runs inside your DeepSeek Harness profile with the permissions of that process.
Vulnerabilities in DSH itself belong to the DSH project; vulnerabilities in this plugin's
code, manifest, or packaging belong here.

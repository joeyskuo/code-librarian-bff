# Security Policy

## Supported Versions

Only the `master` branch receives security updates. Please upgrade to the latest commit before reporting an issue.

## Reporting a Vulnerability

If you discover a security vulnerability, please report it privately rather than opening a public issue.

Use GitHub's private vulnerability reporting via the repository's **Security** tab, or email the maintainer directly. Please include:

- A description of the vulnerability and its impact
- Steps to reproduce
- Affected versions or commits
- Any suggested mitigations

You can expect an initial response within 72 hours. We aim to triage and acknowledge reports within one week, and to release a fix or mitigation within 30 days for high-severity issues.

Please do not publicly disclose the vulnerability until a fix has been released and users have had reasonable time to upgrade.

## Scope

In scope:

- The BFF server itself (Express, agent loop, tool handlers)
- Authentication and rate-limiting code paths
- Dependency vulnerabilities with demonstrable impact on this project

Out of scope:

- Third-party dependencies without demonstrated impact
- Vulnerabilities in the Anthropic API or the code-librarian API (report upstream)
- Social engineering or physical attacks

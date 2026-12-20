# Security

## Secrets

- `cookie.txt`, `token.txt`, `state.json`, `gateway.log*` are ignored by git.
- The gateway only listens on `127.0.0.1`.
- All `/v1/*` routes require `Authorization: Bearer <token.txt>`.
- The cookie is a login credential for `studio.stepx.com`; treat it like a
  password. Never paste it into issues, logs or screenshots.

## Reporting

If you find a vulnerability in this project, please open a private security
advisory on GitHub instead of a public issue.

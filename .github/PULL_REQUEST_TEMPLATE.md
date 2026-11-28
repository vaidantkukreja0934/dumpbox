## What does this change?

Describe the change and why it is needed. Link the issue it addresses.

## Scope

- [ ] This is a small, focused change.
- [ ] I kept the server and client independent (no server code in the client).
- [ ] Visible branding remains lowercase `dumpbox`.
- [ ] Compatibility identifiers were preserved (`DUMPBOX_*`, `dumpbox-client`,
      `dumpbox` executable, API headers).

## Testing

State exactly what you ran and the result. Distinguish **tested on host**,
**tested in container**, **configuration validated only**, and **not tested**.
Do not claim a result you did not obtain.

- [ ] Targeted tests (name them):
- [ ] Broader suite / build (if applicable):
- [ ] Frontend asset drift check (if frontend changed):

## Checklist

- [ ] I added or updated a focused test for non-trivial logic.
- [ ] I did not commit secrets, `.env`, databases, storage, logs or build output.
- [ ] Documentation was updated if behaviour changed.
- [ ] Third-party notices were updated if a dependency changed.

By submitting this pull request I agree that my contribution is licensed under
MIT and that I have the right to submit it.

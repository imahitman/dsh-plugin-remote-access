# Remote-access starter pack

This is the reference setup for this fork's DSH remote access. It is small on purpose: it records the settings and recovery order that make remote access predictable, and what a repository cannot back up for you.

**This repository is not a backup.** GitHub keeps code and documentation only. Sessions, credentials, profile configuration, and the access secret live under `$DSH_HOME`, usually `%USERPROFILE%\.dsh`. See [Back up what a clone cannot restore](#back-up-what-a-clone-cannot-restore).

## Required settings

Use all three together. A fixed port without an access password still needs a rotating ticket on every new device. A password on a random port still forces you to edit the phone bookmark and Android app address after every DSH start.

| Setting | Value | Why |
|---|---|---|
| Allowed subnets | `100.64.0.0/10` (Tailscale's usual IPv4 range) | The plugin binds an interface address inside this range and checks peer IP addresses against it. This is an IP-range check, not tailnet identity. Restrict tailnet device access to port `44043` with Tailscale ACLs. Never widen the range to `0.0.0.0/0`. Do not enable Tailscale Funnel. |
| Port | `44043` (one fixed, free port) | The phone bookmark and the Android app address contain the port. `0` picks a new random port on each DSH start, so those saved addresses go stale. |
| Access password | 4-12 letters or digits, set; 12 recommended | Lets the phone open the bare address and unlock once. Characters are case-sensitive ASCII letters or digits. Twelve characters gives the largest search space the plugin accepts. |

The password and the Tailscale network are then the only credentials for remote access. The access password is not a second factor. Use a unique password that is not reused elsewhere.

The daily phone URL is:

```text
http://<tailscale-ip>:44043/
```

Do not add `?token=...` to the bookmark. The first visit shows the unlock page. The unlock cookie is host-scoped and lasts 30 days while the host, access password, and access secret stay unchanged. It survives a port change, but the bookmark does not. Changing the access password revokes every device. Three wrong entries from one address within ten minutes block that address for 15 minutes.

## Fresh setup

1. Install DSH and this plugin from the checkout you intend to run. Use **Settings → Plugins → Add plugin** with the absolute path to this repository, then restart DSH once. The [plugin README](../README.md#安装) lists the other install routes.
2. Open **Settings → Remote access**.
3. Under **Service**, set **Port** to `44043`. Leave **Allowed subnets** at `100.64.0.0/10`.
4. Under **Access control**, enter a new **Access password** of up to 12 letters or digits. Do not reuse a password from another service.
5. Click **Save**. The listener remounts. If another process already owns `44043`, the plugin falls back to a free port and writes the actual address to the status file. The fallback port is also saved back to `remote-access-config.json`, so it persists across restarts. To return to `44043`, free that port and save `44043` again.
6. On the PC, read the current address from `$DSH_HOME\remote-access-url.txt`. Confirm the status says `Unlock password: set`.
7. Confirm the listener is bound only to the Tailscale address:

   ```powershell
   Get-NetTCPConnection -State Listen -LocalPort 44043 |
     Select-Object LocalAddress, LocalPort, OwningProcess
   ```

8. On the phone, connect Tailscale and open `http://<tailscale-ip>:44043/`. Enter the access password once. If the page asks for a password, remote access is working. A bare address that still demands a token means no password was saved.

The ticket-only mode is still available when no password is set. That mode requires copying the current ticketed URL from the status file after each DSH restart. It is a recovery route here, not the standard setup.

## Rebuild order after losing DSH data

A full loss can remove both `$DSH_HOME` and the local checkouts. Rebuild in this order so the profile does not start half-configured.

1. **Install DSH** and sign in to the required account.
2. **Clone the code.** Clone this repository and the private custom-plugin repository from a known-good branch or commit. Do not assume `main` contains everything the Desktop profile was running. Check `git status`, `git branch -vv`, and the version in DSH.
3. **Restore the profile.** Recover the DSH profile configuration from an encrypted backup or recreate it. This repository does not contain the profile's `package.json`, `cordis.patch.yml`, credentials, sessions, or storage.
4. **Install the plugins** from their restored folders, starting with remote access and the development safeguards. Restart DSH once, then confirm both bundles are enabled.
5. **Apply the required settings** from the previous section. If you restored an old profile, check the port and password instead of assuming they survived.
6. **Verify.** On the phone, the bare URL must show the unlock page and accept the password. A device outside the tailnet must be unable to reach the listener. On the PC, `remote-access-url.txt` must report no blocked hosts and an `Unlock password: set` state.
7. **Check the safeguards.** Confirm `dsh-dev-safeguards` is installed and enabled. Installing the bundle does not add the **Guarded full access** preset. A rebuilt profile must add this entry under `config.presets` in its `permission` row in `cordis.patch.yml`, keeping the existing presets and `defaultPreset`:

   ```yaml
   guarded-full-access:
     sandbox: danger-full-access
     approval: ask
     name: Guarded full access
     description: "Full access for development. Routine actions run without prompts; destructive filesystem, protected DSH/credential, plugin-management, and system changes require approval."
   ```

   Confirm **Guarded full access** appears in the permission picker and select it when needed. Run the safeguard tests from the plugin folder:

   ```powershell
   node --test
   ```

   The guard follows the Session's effective sandbox, not the preset name. Every Session with effective sandbox `danger-full-access` is covered: `guarded-full-access`, stock `danger-full-access`, experimental `auto`, and custom combinations. Guarded full access and Auto review ask a person before a flagged call reaches execution. Stock `danger-full-access` has approval disabled, so the guard denies a flagged call directly; switch to Guarded full access to request approval. Confined `read-only` and `workspace-write` Sessions rely on their sandbox instead. At the time of writing the saved Desktop profile still defaults new Sessions to `workspace-write`; change that only as a deliberate permission decision.

## Back up what a clone cannot restore

The 2026-12-30 incident removed `.dsh` under the real user home. The surviving plugins could be restored from local copies, but the session logs could not. A starter pack in the plugin repository would not have saved them either.

Treat these as separate backup obligations:

| Asset | Where it lives | What to do |
|---|---|---|
| Plugin code and docs | This repository and the private custom-plugin repository | Commit on branches and push them to the remote. Check `git branch -vv` for branches with no upstream or commits ahead of it. A local branch, stash, or checkout is not an off-machine backup. |
| Remote-access access password | Password manager or encrypted backup; the plugin stores a plaintext copy under `$DSH_HOME` | Never commit `remote-access-config.json`, `remote-access-secret`, or `remote-access-url.txt`. The status file contains a live token. |
| DSH sessions and user data | `$DSH_HOME\sessions`, `$DSH_HOME\attachments`, `$DSH_HOME\storages`, and profile files | Back up to storage outside this PC and outside the Windows account that runs DSH. The profile can contain credentials, so encrypt the backup. |
| DSH login and API credentials | DSH credential files and the Windows credential store | Keep them in the password manager or an encrypted vault. Restore them separately; never put them in a Git repository. |

A backup is not real until a restore has been tested on another machine or account. OneDrive or another sync folder under the same Windows profile is still on the same machine and can be removed by the same command.

The reference deployment runs a daily scheduled task that encrypts selected DSH state (sessions, attachments, storages, profile configuration, and DSH root files; not runtimes, tools, caches, or `node_modules`) and uploads it to the private `imahitman/dsh-home-backup` releases. Its newest seven snapshots are kept. `imahitman/dsh-backup-recovery` holds the recovery passphrase as a deliberate same-account escrow: that protects against local data loss, but a compromised GitHub account exposes both archive and key. Move the passphrase to a password manager outside GitHub for stronger separation. The producer, limits, and restore steps are documented in the private backup repository.

## Why these rules exist

The incident command ran through DSH's `pwsh` tool. The assignment `$HOME = ...` failed because `$HOME` is read-only in Windows PowerShell. The command then ran recursive `Remove-Item` against the real user home. The failed assignment is consistent with a cleanup aimed at an isolated test home, but the command source was not persisted. Deletion began immediately, and `.dsh` was gone within seconds, well before the 120-second tool limit. DSH then moved the still-running job to the background.

Two protections follow from that evidence:

- **Do not rely on reassigning `$HOME` to redirect a cleanup.** Use an explicit temporary directory. The `dsh-dev-safeguards` plugin flags assignments to `$HOME` or `USERPROFILE`, deletions and moves outside the workspace or temp directory, and unverifiable targets.
- **Keep a guard and an off-account backup.** The guard is a deterministic mistake check, not an operating-system sandbox. It does not inspect the contents of invoked scripts, tests, package hooks, or compiled tools. Confined `read-only` and `workspace-write` Sessions rely on the sandbox instead. A disabled plugin, already-running processes, and scheduled tasks created outside DSH are outside its checks.

The safeguard rules, limits, and activation steps live in the private `imahitman/dsh-plugins` repository under `dsh-dev-safeguards/README.md`.

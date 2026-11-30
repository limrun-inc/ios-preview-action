# iOS Preview on Simulator Links for Pull Requests

GitHub Action that builds iOS apps on a temporary [Limrun](https://limrun.com) Xcode instance and posts live preview links on pull requests where you can test your app
in an iOS Simulator streamed to your browser.

**This lets you build and preview iOS apps without a Mac.**

## Usage

```yaml
# In your existing workflow
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: ios-preview-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Preview
        uses: limrun-inc/ios-preview-action@main
        with:
          project-path: .
          api-key: ${{ secrets.LIM_API_KEY }}
          xcode-snapshot-key: ios-${{ github.repository_id }}-pr-${{ github.event.pull_request.number }}-workspace
          build-settings: |
            SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) LIMRUN
            APP_CONFIG_DEV_LOGIN_SECRET=${{ secrets.DEV_LOGIN_SECRET }}
```

To preview on an iPhone Duo or an iPad instead of an iPhone, set the simulator model. Each preview link opens its own simulator, so post one link per model when reviewers need both:

```yaml
with:
  project-path: .
  model: iphone-duo
  api-key: ${{ secrets.LIM_API_KEY }}
```

## Preview a Mac app

Set `sdk: macosx` to build a Mac app and post a macOS preview. The link starts a macOS instance that installs the app into `~/Applications` and opens it, with the `env` variables you set. Its comment row says macOS, so a repository can post an iOS and a Mac preview on the same pull request from two steps:

```yaml
with:
  project-path: .
  scheme: MyMacApp
  sdk: macosx
  env: |
    API_URL=https://staging.example.com
  api-key: ${{ secrets.LIM_API_KEY }}
```

A Mac preview takes no `model`, `open-url` or `simulator-snapshot-key`, and does not build Bazel workspaces.

## Keep simulator state between previews

Set `simulator-snapshot-key` to restore installed apps, their data, keychain, and
supported permissions when a reviewer opens a preview. Use `{user}` for a separate
snapshot per reviewer:

```yaml
with:
  api-key: ${{ secrets.LIM_API_KEY }}
  simulator-snapshot-key: myapp-{user}
  xcode-snapshot-key: ios-${{ github.repository_id }}-pr-${{ github.event.pull_request.number }}-workspace
```

The simulator key becomes `snapshot-key` in the Preview URL. The Xcode key
saves and restores the build workspace. You can use either input
on its own or both together.

The older `device-state-key` input remains an alias for `simulator-snapshot-key`.
The older `snapshot-key`, `snapshot-restore-keys`, and `snapshot-paths` inputs remain
aliases for their `xcode-` equivalents. If you set an input and its alias,
their values must match.

## Prepare and reuse the build workspace

Use `prepare` for remote setup or code generation after snapshot restoration and
source sync, before `xcodebuild`. It uses the same sandbox command API as
`lim xcode run`, from the synced project root. For a CocoaPods project:

```yaml
with:
  api-key: ${{ secrets.LIM_API_KEY }}
  xcode-snapshot-key: ios-${{ github.repository_id }}-pr-${{ github.event.pull_request.number }}-workspace
  prepare: |
    bundle install
    bundle exec pod install
```

The script runs with `/bin/sh` and `set -e`. Logs stream to Actions, and a failed
command stops the build while cleanup still runs. `env` remains app-launch
configuration; it is not passed to preparation commands.

`xcode-snapshot-key` restores the previous workspace and saves it on termination. The
first run starts cold. The action waits for restoration before syncing and
observes publication during cleanup; snapshot failures are reported in the logs.
A publication failure warns without discarding a successful preview. Failed
builds may skip publication according to the snapshot service's rules.

Set `xcode-snapshot-restore-keys` to an ordered multiline list for fallbacks. If set,
include the destination key explicitly to try it first. Set `xcode-snapshot-paths` to
one project-relative path per line to save selected directories; omit it to keep
the whole workspace, including source sync state and DerivedData. Use different
keys for different projects, Xcode versions, or concurrent build configurations.
See [disk snapshots](https://docs.limrun.com/docs/ios/snapshots) for matching and
publication behavior.

`prepare` and Xcode snapshot inputs apply to xcodebuild projects. Bazel mode rejects
them because its build runs from the runner's workspace through remote execution.

## Configure the preview app

Set app environment variables with the multiline `env` input. Use `open-url`
to open a URL or app deep link after the app launches:

```yaml
with:
  api-key: ${{ secrets.LIM_API_KEY }}
  env: |
    API_URL=https://api.example.com
    FEATURE_FLAG=1
  open-url: 'myapp://checkout?item=123&source=preview'
```

Each nonblank `env` line uses `KEY=VALUE` syntax. `KEY=` sets an empty value;
if a key appears more than once, the last value wins. Values can contain `=`.
Pass values and URLs as plain text; the action URL-encodes them. These inputs
work with both Xcode and Bazel builds and configure the app when a reviewer
opens the preview.

Use nonsecret values: the generated URL appears in the PR comment, action
output, logs, and browser history.

When the app needs services in your private network, such as a staging API
behind a VPN, set `tunnel` to the name of a
[private tunnel](https://docs.limrun.com/docs/networking/private-tunnels). The
preview simulator attaches to the tunnel before the app launches, so the
tunnel's connector must be running when a reviewer opens the preview:

```yaml
with:
  api-key: ${{ secrets.LIM_API_KEY }}
  tunnel: staging
```

## Images and videos in the pull request

The action can show images and videos produced by earlier workflow steps in
the pull request body:

```yaml
- name: Preview
  uses: limrun-inc/ios-preview-action@main
  with:
    project-path: .
    api-key: ${{ secrets.LIM_API_KEY }}
    media-token: ${{ secrets.MEDIA_TOKEN }}
    media: |
      ./artifacts/home.png#The app home screen
      ./artifacts/walkthrough.mp4
```

GitHub accepts attachment uploads only from user tokens, so `media-token` must
be a personal access token or OAuth token of a user with write access to the
repository. `github.token` does not work. Pull requests from forks get no
secrets, so the step fails there when `media` is set.

The runner must have GitHub CLI v2.99.0 or newer. The `media` input accepts one
local path per line and supports PNG, JPEG, GIF, WebP, SVG, MP4, MOV, and WebM.
Images use the text after `#` as alt text.

The action keeps the media in its own section of the body, between
`<!-- limrun-preview-media -->` and `<!-- /limrun-preview-media -->`, and
replaces that section on every run, so a new push swaps the media instead of
adding another copy. By default the section is appended to the body. To place
it elsewhere, put both markers where you want it, for example in your pull
request template:

```markdown
## Preview

<!-- limrun-preview-media -->
<!-- /limrun-preview-media -->
```

The action never changes body content outside that section.

## Bazel projects

When `project-path` is a Bazel workspace root (has `MODULE.bazel`, `WORKSPACE`, or `WORKSPACE.bazel` directly in it), the action builds with Limrun remote build execution instead of xcodebuild: bazel runs on the runner while all Apple actions execute on the remote Xcode instance, and the resulting app is uploaded as the preview asset. The runner needs `bazelisk` on the PATH (preinstalled on GitHub-hosted runners).

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: limrun-inc/ios-preview-action@main
    with:
      project-path: .
      bazel-target: //App # optional, inferred for single-app workspaces
      api-key: ${{ secrets.LIM_API_KEY }}
```

The xcodebuild-only inputs (`project`, `workspace`, `scheme`, `build-settings`, `prepare`, and Xcode snapshot inputs) fail the run when combined with a Bazel workspace; put your flags in `user.limrun.bazelrc` at the workspace root instead.

Add a `concurrency` group so rapid pushes to the same PR don't run two builds against the same preview at once:

```yaml
concurrency:
  group: ios-preview-${{ github.event.number }}
  cancel-in-progress: true
```

## Setup

1. Create a Limrun account at [console.limrun.com](https://console.limrun.com)
2. Generate an API key in the console settings
3. Add it as `LIM_API_KEY` in your repo's Settings > Secrets and variables > Actions
4. Add the preview step to your existing CI workflow (see examples above)
5. Invite reviewers to your Limrun organization

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `project-path` | On open/sync | `.` | Directory to sync to the temporary Xcode instance. A Bazel workspace here is built with remote build execution instead. |
| `bazel-target` | No | | Bazel label of the app target to build (e.g. `//App`). Inferred for single-app workspaces. |
| `project` | No | | Path to the iOS project file to build. |
| `workspace` | No | | Path to the iOS workspace file to build. |
| `scheme` | No | | The scheme to build. |
| `sdk` | No | `iphonesimulator` | The SDK to build. `macosx` posts a Mac preview; see [Preview a Mac app](#preview-a-mac-app). |
| `model` | No | `iphone` | The iOS simulator model to use for previews. Supported values: `iphone`, `iphone-duo` or `ipad`. |
| `env` | No | | Newline-delimited `KEY=VALUE` app environment variables, included in the preview URL. |
| `open-url` | No | | URL or app deep link to open after the preview app launches. |
| `tunnel` | No | | Name of a private tunnel the preview simulator attaches to before the app launches. Its connector must be running when a reviewer opens the preview. |
| `simulator-snapshot-key` | No | | Save and restore installed simulator apps, their data, keychain, and supported permissions between previews. Use `myapp-{user}` for a separate snapshot per reviewer, or `myapp` to share one within your Limrun organization. Each save replaces the previous snapshot. Adds `snapshot-key=<key>` to the preview URL. Separate from the Xcode workspace `xcode-snapshot-key`. |
| `device-state-key` | No | | Deprecated alias for `simulator-snapshot-key`. If both are set, their values must match. |
| `xcode-version` | No | sandbox default | Xcode major to build with, e.g. `27` (the CI equivalent of `lim xcode version set`). Switches the sandbox when it has another major selected (the other version's build cache is invalidated, so the next build starts cold). |
| `prepare` | No | | Remote shell script after source sync and before xcodebuild. Failure stops the build. |
| `xcode-snapshot-key` | No | | Snapshot publication key; also the default restore key. |
| `xcode-snapshot-restore-keys` | No | | One restore key per line, tried in order. |
| `xcode-snapshot-paths` | No | Whole workspace | One project-relative snapshot path per line. |
| `snapshot-key` | No | | Deprecated alias for `xcode-snapshot-key`. |
| `snapshot-restore-keys` | No | | Deprecated alias for `xcode-snapshot-restore-keys`. |
| `snapshot-paths` | No | | Deprecated alias for `xcode-snapshot-paths`. |
| `build-settings` | No | | Newline-delimited `KEY=VALUE` Xcode build settings for the preview build. Allowlisted safe settings (currently `SWIFT_ACTIVE_COMPILATION_CONDITIONS`) plus any `APP_CONFIG_*` key. |
| `api-key` | Yes | | Limrun API key. Pass as a secret: `${{ secrets.LIM_API_KEY }}` |
| `github-token` | No | `${{ github.token }}` | GitHub token for posting PR comments |
| `media` | No | | Newline-delimited image or video paths to show in the pull request body. Images may include `#alt text`. |
| `media-token` | With `media` | | User token with write access to the repository, used only to upload media. `github.token` does not work. |

## Build-time build settings

Use `build-settings` to pass Xcode build settings into the preview build. Allowed keys are a server-maintained allowlist of safe settings (currently `SWIFT_ACTIVE_COMPILATION_CONDITIONS`) plus any `APP_CONFIG_*` key for app configuration. Keys are passed to xcodebuild verbatim; use `$(inherited)` to append rather than replace.

```yaml
with:
  project-path: .
  scheme: Scripty
  api-key: ${{ secrets.LIM_API_KEY }}
  build-settings: |
    SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) LIMRUN
    APP_CONFIG_DEV_LOGIN_SECRET=${{ secrets.DEV_LOGIN_SECRET }}
```

`SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) LIMRUN` enables `#if LIMRUN` in your Swift sources for preview builds. An `APP_CONFIG_*` value (whose value is redacted in build logs) is referenced from your app's `Info.plist`, for example:

```xml
<key>DevLoginSecret</key>
<string>$(APP_CONFIG_DEV_LOGIN_SECRET)</string>
```

And read it at runtime:

```swift
let secret = Bundle.main.object(forInfoDictionaryKey: "DevLoginSecret") as? String
```

These values are available to the code being built and may be embedded into the app artifact. Use scoped preview/debug values rather than durable secrets. For non-Limrun builds, provide defaults in an `.xcconfig` or scheme, or make the app tolerate missing values.

Pass sensitive `APP_CONFIG_*` values via `${{ secrets.* }}` (e.g. `APP_CONFIG_DEV_LOGIN_SECRET=${{ secrets.DEV_LOGIN_SECRET }}`). GitHub then masks the value everywhere in the run, including the step's input echo. The action additionally masks `APP_CONFIG_*` values in the streamed build output, and the build server redacts them in the command event. A plain (non-`secrets`) value would be visible in the workflow input echo, so do not hardcode sensitive values.

## Outputs

| Output | Description |
|--------|-------------|
| `preview-url` | The preview URL for the uploaded asset |
| `asset-id` | The Limrun asset ID |
| `asset-name` | The resolved asset name |

## Permissions

The workflow needs `pull-requests: write` to post PR comments. Without this, the action uploads the asset but skips the comment with a warning. Media uploads use `media-token`, not the workflow permissions, and the step fails if GitHub rejects them.

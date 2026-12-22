---
description: "Publish and run public or workspace-private IAX functions from Harness."
kind: "package-bundle"
---

# @deepseek-ai/iax-frozen-functions

English | [中文](README.zh.md)

## Summary

Publishes IAX capability packages as public or workspace-private functions. Users can inspect dependencies, launch functions, and enter parameters without a model.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The IAX platform bundle loads this Host and Client plugin for Web and Desktop. The **Functions** section in the left sidebar lists public functions and the private functions of the current local workspace. It sits below New Session, collapses from its header, offers search once the catalog grows past five entries, and scrolls its rows vertically within a bounded height; the collapsed icon rail hides it. Each function row ends with a delete button that asks for confirmation and removes only that published private or public copy, leaving the source capability package untouched. The New Session screen can list and run public functions before a Session exists.

Open **Publish function** in a workspace and choose an active capability package. The preview shows which scopes are eligible, the parameters supplied at publication, and any detected model or network dependencies. Choose **Private** for the current workspace or **Public** for all workspaces in this Harness installation. Function publishing copies the current capability package and its supporting files, records the source hash, and generates an icon from its title and name. A public publication is refused for detected workspace dependencies, including fixed path inputs. Move workspace-specific data to run-time inputs and package the revised capability before publishing it publicly.

Open **Publish app** in the same section to choose published functions from the public store and all known workspaces' private stores. Unavailable functions show the reason, and each app can include one function per name. Choose Mining (`IamMining`), Architecture (`IaaArchitecture`), or Civil (`IacCivil`) and an output path in the workspace. The published app retains `function.json` in `workflows/<name>/`, so both parameter dialogs prefill the published values. A successful run appears above the composer in Harness or in the native app's right-hand dock. Click a result file to open it or expand the report for more detail. For supported formats, the native app uses the normal document open flow of the current view. Harness keeps the latest result in its originating session until it is dismissed, replaced, or the page reloads.

Select a function to open its parameter dialog. Its header puts the generated icon before the function title, and hovering the title shows the function description, so no separate info control takes space. Fields render by kind: checkboxes for required booleans and choice lists, dropdowns for optional booleans and enums, number and text inputs, and path inputs with a single File or Folder picker chosen from the declaration (directory cues such as `dir`, `folder`, `workspace`, or a directory description select the folder picker). Manifest defaults and `suggested` values prefill their fields; fixed parameters are applied first; when the Session has a usable model, opening the dialog also sends one auxiliary request that infers remaining parameters from the conversation context and any unsent draft and fills the values into the matching fields. Sidebar rows show the full function title and truncate it with an ellipsis only when space is tight; the full title stays in the tooltip and accessible name. Functions with many inputs use multiple columns. While a run is in progress the dialog shows activity and elapsed time, and a successful run closes it automatically. The result and any files the run produced appear in the panel above the composer; clicking a listed file opens it. A public run without a Session uses a separate local output workspace and returns its path with the result. If the Session has a configured model route, the form can add an assistant request to the composer, including values already entered. Send the request to let the assistant inspect the input declarations and ask for values it cannot infer. Local execution leaves model-backed skills unavailable and displays any workflow-specific limitations before running.

## Understand the implementation

Protected IAX profiles set `allowModelAssistance: false`. The function dialog uses the manifest defaults and user-supplied values and hides assistant actions. Opening it does not make a model request.

The plugin registers the list in the sidebar's `sidebar.sections` slot and the result notice above the composer in `conversation.composer.launchers`. It adds `iax_function_publish`, `iax_function_list`, and `iax_function_run`; the desktop-app dialog reads `GET /iax-app-publisher/functions` and posts `POST /iax-app-publisher/publish`, both owned by the app-publisher plugin. To inspect a workflow without writing a publication, call `iax_function_publish` with `preview: true`. The tool also accepts `frozen_parameters` to capture validated overrides. Defaults and single-choice enums supply initial values in both publishing paths. The browser dialog also starts from manifest `suggested` values and treats a required boolean without a value as false. `POST /iax-functions/suggest` checks the Session's configured model and workspace, streams one tool-free request declared with purpose `iax-frozen-function-suggest` over the derived conversation messages and draft, and keeps only parsed values that satisfy the declarations; failures answer an empty map so the dialog keeps its manifest defaults. The active workflow program stays authoritative. To remove an AI step, package a revised capability with deterministic code or explicit inputs, then preview again.

Private functions are stored in `<workspace>/.iax/functions`. Public functions are stored in `publicRoot`, `$IAX_FUNCTIONS_DIR`, or `<home>/iax/functions` in that order. The owner-only HTTP routes take a Session ID to locate the workspace on the Host. Listing and direct execution start without looking up a model catalog. The assistant action checks the selected Session route against the catalog separately. Catalog entries report configuration. Endpoint failures surface through the conversation.

A completed run lists the files its report names — `run.result_path`, `result_path`, `artifacts`, `out`, output-like fields such as `output_path` or `created_files`, and any other reported file written during the run — in the panel above the composer, resolving relative paths beside the result file and then in the execution workspace; pre-existing input paths are not listed. The runner uses the IAM AlgorithmBridge with the deployment's program sandbox. `python`, `pythonPath`, `bridge`, `platformRoot`, `programRunner`, and `timeoutSeconds` configure the runner. A `bridge` override must support `workflow-run --published-function`. `allowUnsafeExecution` is for trusted local development. The package reuses the IAM bridge cancellation path when a request closes.

## Dev Note

The source tests cover the publication store, tools, and HTTP handlers. The keyless Web smoke runs through the shipped profile and the browser composer.

## Model Experience

### Functions

#### What the model sees

`iax_function_publish` and `iax_function_list` expose input declarations, publication eligibility and offline findings. `iax_function_run` returns questions in manifest order for missing required values. Opening a browser dialog on a Session with a usable model also sends one auxiliary tool-free request containing the declarations and recent conversation context plus the unsent draft; its answer fills browser fields and is not appended to the Session log as a model request. The function library enters a conversation through tool results or user-submitted assistant requests. Icons stay in the browser catalog.

#### Token effect

The tool declarations are available in a composed profile. The assistant receives function details through explicit list and run results. Opening a function dialog with a usable model adds one auxiliary inference request whose size follows the recent conversation excerpt.

#### KV Cache effect

Publishing or refreshing the library does not modify the model's request prefix. The dialog inference request is a separate auxiliary call.

## Known Limitations and Deferred Work

- Portability and offline findings come from static checks of the manifest, copied source files, and fixed parameter values. Code that constructs dependencies dynamically should declare `workspace_bound`, `ai_dependencies`, or `network_dependencies` in the source manifest.
- The local runner can attempt workflows with reported limitations. The workflow and deployment sandbox control their actual network access.
- Context inference needs a configured model and conversation or draft content; it is a suggestion the user can edit, and an unavailable or malformed answer leaves the manifest defaults in place. A browser page outside the Desktop app cannot read an absolute host path from a file picker, so its File button falls back to the chosen file name; use the Desktop app or type the host path when an absolute path is required.
- The result panel lists files named by the workflow report (`run.result_path`, `result_path`, `artifacts`, `out`, output-like path fields, and other file paths created during the run); files never mentioned in the report and directories such as `.iamset` bundles are not listed.

---
description: "Publish and run public or workspace-private IAX frozen functions from Harness."
kind: "package-reference"
---

# @deepseek-ai/iax-frozen-functions

English | [中文](README.zh.md)

## Summary

Publishes frozen IAX workflows as public or workspace-private functions. Users can inspect dependencies, launch functions, and enter parameters without a model.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

The IAX platform bundle loads this Host and Client plugin for Web and Desktop. **Frozen functions** above the composer shows public functions and the private functions of the current local workspace. The strip scrolls horizontally and offers search as the catalog grows. The New Session screen can list and run public functions before a Session exists.

Open **Publish** in a workspace and choose an active workflow. The preview shows which scopes are eligible, the parameters supplied at publication, and any detected model or network dependencies. Choose **Private** for the current workspace or **Public** for all workspaces in this Harness installation. Publication copies the current workflow and its supporting files, records the source hash, and generates an icon from its title and name. A public publication is refused for detected workspace dependencies, including frozen path inputs. Move workspace-specific data to run-time inputs and freeze the revised workflow before publishing it publicly.

Select a function to enter its remaining parameters and run locally. If the Session has a configured model route, the form can add an assistant request to the composer, including values already entered. Send the request to let the assistant inspect the input declarations and ask for values it cannot infer. Local execution leaves model-backed skills unavailable and displays any workflow-specific limitations before running. A public run without a Session uses a separate local output workspace and returns its path with the result.

## Understand the implementation

The plugin adds `iax_function_publish`, `iax_function_list`, and `iax_function_run`. To inspect a workflow without writing a publication, call `iax_function_publish` with `preview: true`. The tool also accepts `frozen_parameters` to capture validated overrides. Defaults and single-choice enums supply initial values in both publishing paths. The active workflow program stays authoritative. To remove an AI step, freeze a revised workflow with deterministic code or explicit inputs, then preview again.

Private functions are stored in `<workspace>/.iax/functions`. Public functions are stored in `publicRoot`, `$IAX_FUNCTIONS_DIR`, or `<home>/iax/functions` in that order. The owner-only HTTP routes take a Session ID to locate the workspace on the Host. Listing and direct execution start without looking up a model catalog. The assistant action checks the selected Session route against the catalog separately. Catalog entries report configuration. Endpoint failures surface through the conversation.

The runner uses the IAM AlgorithmBridge with the deployment's program sandbox. `python`, `pythonPath`, `bridge`, `platformRoot`, `programRunner`, and `timeoutSeconds` configure the runner. A `bridge` override must support `workflow-run --published-function`. `allowUnsafeExecution` is for trusted local development. The package reuses the IAM bridge cancellation path when a request closes.

## Dev Note

The source tests cover the publication store, tools, and HTTP handlers. The keyless Web smoke runs through the shipped profile and the browser composer.

## Model Experience

### Frozen functions

#### What the model sees

`iax_function_publish` and `iax_function_list` expose input declarations, publication eligibility and offline findings. `iax_function_run` returns questions in manifest order for missing required values. The function library enters a conversation through tool results or user-submitted assistant requests. Icons stay in the browser catalog.

#### Token effect

The tool declarations are available in a composed profile. The assistant receives function details through explicit list and run results.

#### KV Cache effect

Publishing or refreshing the library does not modify the model's request prefix.

## Known Limitations and Deferred Work

- Portability and offline findings come from static checks of the manifest, copied source files, and frozen parameter values. Code that constructs dependencies dynamically should declare `workspace_bound`, `ai_dependencies`, or `network_dependencies` in the source manifest.
- The local runner can attempt workflows with reported limitations. The workflow and deployment sandbox control their actual network access.

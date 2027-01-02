## Preview

- button "Learn recent operations"
- status: Learning requested. Check the conversation for the result.

## Logged learning request

请从这次视图操作示范提炼一份工作区业务参考草稿。先识别用户可能的业务意图，再归纳已观察到的步骤和有证据支持的候选规则。

引用 observations.facts 中的数字 id。撤销、重做和失败应按实际结果描述。根据丢失、拒绝、截断、不同编辑实例和缺少的业务背景说明未知项。一次示范无法确定的条件请填入 unknowns，证据不足时 rules 留空。

下面的 JSON 只包含操作类别、顺序和结果；省略 source 表示 wasm，省略 editor 表示单一编辑实例，省略 complete 表示选择集完整，省略 truncated 表示未截断。请根据这些摘要提出假设，并保留需要用户确认的细节。

调用 iax_view_save_business_reference 一次，用 JSON 的 id 作为 capture_id。工具成功后说明保存位置、推断的意图和需用户核实的问题。若工具失败，请说明具体原因。

## Assistant response

Saved the layer review demonstration.

{{#if directItems.length}}
[Discord media]
{{#each directItems}}
- {{summary}}
{{#if inlineText}}
{{inlineText.fence}}{{inlineText.language}}
{{inlineText.content}}
{{inlineText.fence}}
{{/if}}
{{/each}}
{{/if}}
{{#each sections}}

{{heading}}{{#if author}} (from {{author}}){{/if}}
{{#if text}}
{{text}}
{{/if}}
{{#each items}}
- {{summary}}
{{#if inlineText}}
{{inlineText.fence}}{{inlineText.language}}
{{inlineText.content}}
{{inlineText.fence}}
{{/if}}
{{/each}}
{{/each}}
{{#if artifactGuidance}}

{{artifactGuidance}}
{{/if}}

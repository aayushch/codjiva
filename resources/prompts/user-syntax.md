{{^current}}Write a syntax for the log file `{{path}}`.
{{/current}}{{#current}}Change this syntax file{{#path}}, which is for the log file `{{path}}`{{/path}}:

````toml
{{current}}
````

What the user asks for:

{{request}}

Write the whole file again with what the user asks for. Keep everything the user did not ask to change.
{{/current}}{{#sample}}
{{sample}}
{{/sample}}{{^sample}}
You get no sample of a log this time. The app only reads your file, and tries it on no line.
{{/sample}}{{#report}}
Your earlier file:

````toml
{{earlier}}
````

The app read it{{#sample}} and tried it on the log{{/sample}}, and this does not fit:

{{report}}

Write the whole file again with that put right. Reply with the file only.
{{/report}}

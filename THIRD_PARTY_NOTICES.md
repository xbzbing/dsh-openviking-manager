# Third-party notices

## OpenViking source-derived contract patterns

The JavaScript grammar patterns in the OpenViking contract modules are derived
from `@openviking/dsh-memory-plugin` (OpenViking), distributed under the Apache
License, Version 2.0.

Source: [volcengine/OpenViking](https://github.com/volcengine/OpenViking),
`examples/dsh-memory-plugin` and its shared memory-plugin sources.

Changes in this project: selected helper statements were transformed into
nonexecuting AST comparison patterns, with binding/control-flow checks and a
bounded compatibility grammar. This project does not modify the installed
official runtime.

The original Apache-2.0 license text is distributed in
[licenses/openviking-apache-2.0.txt](licenses/openviking-apache-2.0.txt).
These notices do not change the MIT license of this project's independently
authored code.

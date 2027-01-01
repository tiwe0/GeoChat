# Security policy

## Reporting a vulnerability

Please do not open a public issue. Email [contact@ivory.cafe](mailto:contact@ivory.cafe) and include:

- the affected version and operating system
- the steps to reproduce the problem
- what an attacker could do with it

Remove API keys and personal data from logs, screenshots, and sample files before you send them. If you can, check
that the problem still exists in the [latest release](https://github.com/tiwe0/GeoChat/releases).

## Areas of particular interest

- access to the local backend from other programs or web pages
- exposure of stored model API keys
- app updates and problem library downloads that bypass verification
- model output or canvas content that runs code outside the canvas

Vulnerabilities in GeoGebra itself or in a model provider's service are best reported to them directly. If GeoChat's
bundled GeoGebra build is affected, please tell us as well.

## 中文说明

请不要通过公开 issue 报告安全漏洞。请发邮件至 [contact@ivory.cafe](mailto:contact@ivory.cafe)，写明受影响的版本和操作系统、复现步骤以及可能造成的影响，并先去掉日志、截图和示例文件里的 API Key 与个人信息。

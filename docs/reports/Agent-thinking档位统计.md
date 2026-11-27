# thinking 档位的推理量分布（math 场景，重复采样）

推理 tokens = 该次运行所有请求里上游报告的 reasoning/thinking tokens 之和。

## claude

| 档位 | n | 通过 | 推理 tokens 均值 | 标准差 | 中位数 | 最小–最大 | 线上 thinking/reasoning 字段（首个带工具请求） |
|---|---|---|---|---|---|---|---|
| default | 8 | 8/8 | 141 | 35 | 145 | 87–201 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"high"}}` |
| disable-thinking | 8 | 8/8 | 143 | 46 | 135.5 | 81–235 | `{"output_config":{"effort":"high"}}` |
| high | 8 | 8/8 | 128 | 52 | 122.5 | 60–225 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"high"}}` |
| low | 8 | 8/8 | 102 | 23 | 99 | 65–132 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"low"}}` |
| max | 8 | 8/8 | 160 | 73 | 154 | 74–280 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"max"}}` |
| medium | 8 | 8/8 | 178 | 63 | 162.5 | 95–300 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"medium"}}` |
| thinking-tokens-0 | 8 | 8/8 | 137 | 79 | 117 | 60–314 | `{"output_config":{"effort":"high"}}` |
| xhigh | 8 | 8/8 | 132 | 33 | 133.5 | 96–182 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"xhigh"}}` |
| thinking-tokens-4000 | 2 | 2/2 | 126 | 54 | 125.5 | 87–164 | `{"thinking":{"type":"adaptive","display":"omitted"},"output_config":{"effort":"high"}}` |

两两比较（均值差，排列检验 p；p<0.05 才视为样本里有可见差异）：

- low(n=8, 均值 102) vs high(n=8, 均值 128): 差 26，p=0.229
- low(n=8, 均值 102) vs xhigh(n=8, 均值 132): 差 29，p=0.061
- low(n=8, 均值 102) vs max(n=8, 均值 160): 差 57，p=0.047
- default(n=8, 均值 141) vs low(n=8, 均值 102): 差 -38，p=0.022
- thinking-tokens-0(n=8, 均值 137) vs default(n=8, 均值 141): 差 4，p=0.930
- disable-thinking(n=8, 均值 143) vs default(n=8, 均值 141): 差 -2，p=0.911

## codex

| 档位 | n | 通过 | 推理 tokens 均值 | 标准差 | 中位数 | 最小–最大 | 线上 thinking/reasoning 字段（首个带工具请求） |
|---|---|---|---|---|---|---|---|
| default | 8 | 8/8 | 210 | 106 | 152.5 | 126–416 | `{"reasoning":{"summary":"auto"},"include":["reasoning.encrypted_content"]}` |
| high | 8 | 8/8 | 155 | 51 | 140 | 106–260 | `{"reasoning":{"effort":"high","summary":"auto"},"include":["reasoning.encrypted_content"]}` |
| low | 8 | 8/8 | 217 | 107 | 183.5 | 112–434 | `{"reasoning":{"effort":"low","summary":"auto"},"include":["reasoning.encrypted_content"]}` |
| medium | 8 | 8/8 | 170 | 60 | 150 | 100–268 | `{"reasoning":{"effort":"medium","summary":"auto"},"include":["reasoning.encrypted_content"]}` |
| minimal | 8 | 8/8 | 141 | 76 | 151 | 0–225 | `{"reasoning":{"effort":"minimal","summary":"auto"},"include":["reasoning.encrypted_content"]}` |
| xhigh | 8 | 8/8 | 179 | 77 | 161.5 | 58–303 | `{"reasoning":{"effort":"xhigh","summary":"auto"},"include":["reasoning.encrypted_content"]}` |

两两比较（均值差，排列检验 p；p<0.05 才视为样本里有可见差异）：

- low(n=8, 均值 217) vs high(n=8, 均值 155): 差 -62，p=0.166
- low(n=8, 均值 217) vs xhigh(n=8, 均值 179): 差 -39，p=0.432
- minimal(n=8, 均值 141) vs high(n=8, 均值 155): 差 14，p=0.683
- default(n=8, 均值 210) vs low(n=8, 均值 217): 差 7，p=0.884

## opencode

| 档位 | n | 通过 | 推理 tokens 均值 | 标准差 | 中位数 | 最小–最大 | 线上 thinking/reasoning 字段（首个带工具请求） |
|---|---|---|---|---|---|---|---|
| default | 8 | 8/8 | 251 | 78 | 253.5 | 138–373 | `{}` |
| high | 8 | 8/8 | 294 | 64 | 282 | 236–431 | `{"reasoning_effort":"high"}` |
| low | 8 | 8/8 | 287 | 113 | 275 | 133–462 | `{"reasoning_effort":"low"}` |
| max | 8 | 8/8 | 221 | 77 | 188.5 | 144–337 | `{}` |
| medium | 8 | 8/8 | 273 | 97 | 275.5 | 156–402 | `{"reasoning_effort":"medium"}` |
| minimal | 8 | 8/8 | 297 | 124 | 319 | 68–473 | `{}` |

两两比较（均值差，排列检验 p；p<0.05 才视为样本里有可见差异）：

- low(n=8, 均值 287) vs high(n=8, 均值 294): 差 7，p=0.880
- low(n=8, 均值 287) vs max(n=8, 均值 221): 差 -66，p=0.188
- minimal(n=8, 均值 297) vs high(n=8, 均值 294): 差 -3，p=0.950
- default(n=8, 均值 251) vs low(n=8, 均值 287): 差 36，p=0.481

## pi

| 档位 | n | 通过 | 推理 tokens 均值 | 标准差 | 中位数 | 最小–最大 | 线上 thinking/reasoning 字段（首个带工具请求） |
|---|---|---|---|---|---|---|---|
| default | 8 | 8/8 | 94 | 15 | 90.5 | 84–130 | `{"reasoning_effort":"medium"}` |
| high | 8 | 8/8 | 87 | 14 | 85.5 | 66–105 | `{"reasoning_effort":"high"}` |
| low | 8 | 8/8 | 74 | 17 | 71.5 | 45–97 | `{"reasoning_effort":"low"}` |
| max | 8 | 8/8 | 85 | 11 | 85.5 | 69–103 | `{"reasoning_effort":"high"}` |
| medium | 8 | 8/8 | 89 | 14 | 85 | 68–107 | `{"reasoning_effort":"medium"}` |
| minimal | 8 | 8/8 | 75 | 15 | 73.5 | 53–99 | `{"reasoning_effort":"minimal"}` |
| off | 8 | 8/8 | 80 | 18 | 79.5 | 51–111 | `{}` |
| xhigh | 8 | 8/8 | 94 | 15 | 92.5 | 76–127 | `{"reasoning_effort":"high"}` |

两两比较（均值差，排列检验 p；p<0.05 才视为样本里有可见差异）：

- low(n=8, 均值 74) vs high(n=8, 均值 87): 差 14，p=0.114
- low(n=8, 均值 74) vs xhigh(n=8, 均值 94): 差 20，p=0.022
- low(n=8, 均值 74) vs max(n=8, 均值 85): 差 11，p=0.175
- minimal(n=8, 均值 75) vs high(n=8, 均值 87): 差 12，p=0.124
- default(n=8, 均值 94) vs low(n=8, 均值 74): 差 -20，p=0.019
- off(n=8, 均值 80) vs high(n=8, 均值 87): 差 8，p=0.375
- off(n=8, 均值 80) vs low(n=8, 均值 74): 差 -6，p=0.511


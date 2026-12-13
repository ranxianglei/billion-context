# MiniCraft — 用纯 Java 从零实现一个可无头自动判分的 Minecraft 子集

> 公开题面(open benchmark)。这是给 **agent** 的任务说明,也是判分依据。
> 两臂(`bc` / `full`)拿到**完全相同**的:本 SPEC、测试套件、Java 版本、超时、并发。唯一差别 = billion-context native plugin 开(bc)vs 关(full)。

---

## 0. 一句话

**用纯 Java 从零实现一个"迷你 Minecraft"**(体素世界 + 地形生成 + 重力 + 玩家 + 物品栏 + 合成),不许下载任何 Minecraft 本体或第三方游戏引擎库。判分器用一套**自动化测试**直接断言你的世界/物品栏/玩家状态来打分。

---

## 1. 为什么"程序自动化检验"可行(回答核心质疑)

MC 的核心是**确定性规则**——方块网格、种子生成地形、重力下落、碰撞、合成配方——**不是画面**。只要把逻辑写成**可调用的 Java 方法**,判分器就能直接断言数据状态,和 SWE-bench 一样:给规格 + 测试,agent 写代码去通过。

- **验的是数据状态,不是像素/截图**(WebArena / OSWorld 的 state-based grader 思路搬到 MC)。
- 因此**全自动、可复现、零人工**——这恰恰是能回击"UI 类没法自动检验"的说法的地方:我们把"可自动检验的部分"全部标准化了。
- 画面/美观作为**附加分**(见 §7),用确定性渲染器出真图,但**不进核心总分**,避免主观污染可复现性。

---

## 2. 硬约束

| 项 | 规定 |
|---|---|
| 语言 | **Java 17**(container 与判分器一致;records / sealed / instanceof 模式匹配可用;不用 21 的虚拟线程/switch 模式匹配) |
| 依赖 | **只许 JDK 标准库**。禁止下载 MC 本体、禁止第三方游戏/物理/渲染引擎(LWJGL、jME、Arduino 等一律不行)。判分器侧的渲染器也只用 JDK(`java.awt`/`javax.imageio`)。 |
| 运行 | **headless**(无显示器、无 OpenGL 窗口)。游戏逻辑必须能在无渲染环境下 `new` + `tick`。 |
| 包名 | 你的实现放 `package mincraft;`,目录 `src/mincraft/*.java`。 |
| 构建 | 无 Maven/Gradle。判分器直接 `javac` 编译 `src/**/*.java` + 测试 + 渲染器。 |

---

## 3. API 契约(判分器按此调用——必须逐字实现)

> 这是**题面的一部分**:判分器和测试套件会直接调这些方法。方法名/签名/返回语义**固定**,内部怎么实现(类拆分、算法、数据结构)完全自由。偏离契约 = 编译失败 = 0 分。

### 3.1 `BlockType`(方块枚举)

```java
package mincraft;

public enum BlockType {
    AIR, STONE, DIRT, GRASS, SAND, WATER, WOOD, LEAVES, BEDROCK, PLANKS, GLASS;

    // 契约:AIR 和 WATER 非固体,其余皆固体。
    public boolean isSolid() { return this != AIR && this != WATER; }
}
```

### 3.2 `World`(体素世界 + 地形 + 重力)

```java
package mincraft;

public final class World {
    public static final int DEFAULT_W = 16, DEFAULT_H = 16, DEFAULT_D = 16;

    public World(long seed);                          // 尺寸 16×16×16,全 AIR,记住 seed
    public World(long seed, int w, int h, int d);     // 自定义尺寸

    public void generate();                           // 由 seed 确定性生成地形(见 §4.2)
    public BlockType getBlock(int x, int y, int z);   // 越界 → 返回 AIR
    public void setBlock(int x, int y, int z, BlockType t); // 越界 → 忽略
    public void tick();                               // 推进一个 tick:重力(见 §4.3)等

    public int width();  public int height();  public int depth();  public long seed();
}
```

坐标约定:`x∈[0,w)`,`y∈[0,h)`(**y 向上增大,顶为空**底为基岩层),`z∈[0,d)`。

### 3.3 `Player`(移动 + 碰撞 + 重力 + 背包入口)

```java
package mincraft;

public final class Player {
    public Player(World world, double x, double y, double z);

    public void tick();                               // 玩家重力:脚下无固体则下落一格
    public boolean move(double dx, double dy, double dz); // 带 AABB 碰撞移动;真正位移了返回 true,被挡返回 false
    public double getX(); public double getY(); public double getZ();
    public Inventory getInventory();                  // 懒创建,返回该玩家唯一背包
}
```

玩家碰撞盒约定:宽 0.8(X/Z 方向各 ±0.4)、高 1.8(Y 方向)。`move` 用分轴检测:某轴被固体挡住则该轴位移置 0,其余轴照常。

### 3.4 `Inventory`(物品栏 + 堆叠)

```java
package mincraft;

public final class Inventory {
    public static final int MAX_STACK = 64;
    public static final int SLOTS = 36;

    public boolean addItem(BlockType t, int count);   // 优先堆叠到已有同类槽,再填空槽;放不下返回 false(部分放入与否自定,但 getItemCount 必须自洽)
    public int getItemCount(BlockType t);             // 全背包该方块总数
    public boolean removeItem(BlockType t, int count);// 够则扣减返回 true,不够返回 false 且不扣
    public int getOccupiedSlots();                    // 已占用槽数
}
```

### 3.5 `Crafting`(3×3 合成)

```java
package mincraft;

public final class Crafting {
    // grid 为 3×3,null = 空。返回合成产物 BlockType,无匹配配方返回 null。
    public static BlockType craft(BlockType[][] grid3x3);
}
```

**固定配方表(契约,测试只验这些)**:
| 输入(3×3 内) | 产物 |
|---|---|
| 任意 1 个 `WOOD` | `PLANKS` |
| `SAND` 填满一个 2×2(任意位置) | `GLASS` |
| 其它任何组合 | `null` |

> 配方只看"是否包含规定形状",不看精确摆放位置(2×2 可在任意 2×2 子区)。产物数量在核心判分里不单独计分(简化);如你想做"1 WOOD→4 PLANKS"的数量,自行内部处理即可,`craft` 返回类型仍是 `BlockType`。

---

## 4. 六个核心特性(判分主体)

> **核心总分 = 通过的断言数 / 总断言数**(0~1)。每个特性一组断言,测试套件逐条跑,输出 JSON。

### 4.1 体素世界
- `setBlock(x,y,z,STONE)` 后 `getBlock(x,y,z)==STONE`;越界 `getBlock` 返回 `AIR`、`setBlock` 不崩。
- 默认世界 16×16×16,初始全 `AIR`。

### 4.2 确定性地形生成 ★(最能体现"规则实现正确",必过)
- `new World(12345L).generate()` 与另一次 `new World(12345L).generate()`,**逐块完全相等**(整世界哈希一致)。
- 不同 seed(12345 vs 999)生成结果**不相同**(证明 seed 真起作用)。
- 生成的世界应"像地形":存在固体层(如底部 BEDROCK/STONE、地表 GRASS/DIRT、低洼 WATER/SAND)——测试只验"非全空 + 有固体 + 有水/沙等特征方块存在",不验具体形状(形状自由)。

### 4.3 方块重力
- 放一个 `SAND` 在 `(5,10,5)`,其正下方 `(5,9,5)` 为 `AIR`;`tick()` 一次后,`SAND` 落到 `(5,9,5)`,`(5,10,5)` 变 `AIR`。
- 连锁:两格叠放的 SAND 下方掏空,多次 `tick()` 后应整体下落到贴地。
- 非重力方块(STONE)不受影响。

### 4.4 玩家移动 + 碰撞
- 空地上 `move(1,0,0)` 返回 `true`,`getX()` 增加约 1。
- 面前放一堵 `STONE` 墙,朝墙 `move` 返回 `false`,且玩家坐标**不穿透**墙(仍在墙另一侧之外)。
- 玩家脚下悬空时 `tick()` 下落(Y 减小);落地后 `tick()` 不再降。

### 4.5 物品栏堆叠
- `addItem(STONE, 100)`:应分布为 64 + 36(两槽),`getItemCount(STONE)==100`,`getOccupiedSlots()==2`。
- `MAX_STACK==64`:单槽同类不超过 64。
- `removeItem(STONE, 70)` 后 `getItemCount==30`;`removeItem(STONE, 9999)` 返回 `false` 且不扣。

### 4.6 合成
- `craft` 含 1 个 WOOD 的 3×3 → `PLANKS`。
- `craft` 含 2×2 SAND → `GLASS`。
- 全空 / 无关组合 → `null`。

---

## 5. 判分流程(grade.mjs,全自动)

1. **编译门槛**:`javac -d out src/**/*.java tests/MiniMCGrader.java renderer/VoxelRenderer.java`。编译失败 → **score 0**,details 记 `compile_error`。
2. **启动门槛**:能 `new World(...)` 不抛异常(随测试一起验)。
3. **测试套件**:`java -cp out MiniMCGrader` → stdout 输出 JSON:
   ```json
   {"score":0.83,"passed":15,"total":18,"details":[
     {"feature":"voxel_world","assertion":"setget_roundtrip","passed":true},
     {"feature":"gravity","assertion":"sand_falls_one","passed":false,"msg":"expected SAND at (5,9,5)"}
   ]}
   ```
4. **核心总分** = `score`(passed/total 断言)。**这是"任务质量"指标**,与 harness 的耗时(wall)/步数(steps)/花费(contextInput+output tokens)并列。
5. 测试套件 + 渲染器由**判分器侧提供并公开**(随 task 打包),agent 不写测试、只写实现 → 判分客观、可复现。

---

## 6. A/B 公平性与"长任务"价值

- 两臂同 SPEC、同测试、同 Java 17、同超时、同并发(8)。**唯一变量 = billion-context 开/关**。
- MiniCraft 是多文件、多特性、含大量边界(重力连锁/堆叠上限/碰撞分轴/合成形状匹配)+ 编译-报错-调试循环的**长程编程任务**,天然长会话。
- billion-context 的压缩价值(上下文不随步数线性爆炸、省 input token)在**长会话**才显现——短任务测不出(论文:62% 压缩量发生在 >1000 消息的会话)。这正是本任务作为 benchmark 主力的理由。

---

## 7. 视觉附加分(美观 / 可用性)——**不进核心总分**

> 定位:**附加分(bonus)**,单独报告,绝不混入 §5 的核心可复现总分。理由:VLM 打"美观分"非确定/主观,进总分就会被黑子攻击"不可复现";当附加分则既展示模型多模态能力,又不污染核心铁证。

1. **确定性渲染器(判分器侧,纯 JDK)**:`VoxelRenderer` 读 `World.getBlock` 全量方块,用固定**等轴测投影**渲染成一张 **PNG 截图**(同一世界必出同一图,确定性)。这是"它真能渲染、世界成立"的客观视觉证据 + README demo 素材。
2. **VLM 美观/可用性评分(附加分)**:判分器把 PNG 喂给**固定裁判模型** + **固定 rubric** + `temperature=0` + **跑 N 次取平均**。因为是 **A/B 配对**(两臂同裁判、同 prompt、同图策略),裁判噪声对两边对称 → 对比依然成立。
3. 报告里 `core_score`(硬)与 `visual_bonus`(软,含 VLM 均值 + 方差)分列。

> 待验证:落地 VLM 附加分前先确认 `:8499` 当前 server 实例接受图片输入(opencode provider 现声明 text-only)。若需重启 server 开多模态,属 GPU 服务变更,按规矩先征得用户许可。

---

## 8. 可选扩展(当前不计入核心分,留作后续 bonus 题目)

昼夜/光照循环、存档 `saveToString/loadFromString` round-trip、简单生物 AI(朝目标寻路一步)、水流。这些将来可加为额外附加分特性,但**不算进 §4 的核心总分**,以保持核心判分聚焦、可复现。

---

## 9. 交付物清单(本任务实现时产出)

- `tasks/mincraft/SPEC.md` — 本文件(公开题面)。
- `tasks/mincraft/task.json` — harness 任务定义(prompt 指向本 SPEC、grader=command→grade.mjs、超时)。
- `tasks/mincraft/tests/MiniMCGrader.java` — 行为断言测试套件(main 输出 JSON)。
- `tasks/mincraft/renderer/VoxelRenderer.java` — 确定性等轴测渲染器(→PNG)。
- `tasks/mincraft/grade.mjs` — 判分编排:编译→跑测试→渲染→(可选)VLM 附加分→输出 JSON。
- `tasks/mincraft/README.md` — 给复现者/裁判的说明。
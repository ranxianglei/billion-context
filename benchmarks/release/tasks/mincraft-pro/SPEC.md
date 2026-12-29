# mincraft-pro 规格:用纯 Java 从零「基本复刻原版 Minecraft 核心机制」(headless、确定性、自动判分)

> 本文件是**权威 API 契约**。判分器(`MiniMCProGrader`)按本规格逐项断言。
> 类名 / 方法名 / 签名 / 常量 / 枚举值 / 数值都**不得偏离**,否则编译失败或断言不匹配 = 该项 0 分。
> 只许用 **JDK 标准库(Java 17)**;不下载 Minecraft、不用任何第三方游戏/渲染/构建库。
> **headless**:不要求渲染画面(渲染是判分器侧的附加分,与你无关);所有系统必须可在无图形环境下 `tick`/运行。
> 代码写在当前工作目录 `src/mincraftpro/` 下,**所有类 `package mincraftpro;`**。

---

## 0. 总览:9 大系统

| # | 系统 | 核心类 |
|---|---|---|
| 1 | 物品与方块注册表 | `Item`(枚举)、`Tool`、`ToolType` |
| 2 | 体素世界 + 区块 | `World`、`Chunk` |
| 3 | 程序化地形生成 | `World.generate()`、`Biome`、`Noise` |
| 4 | 方块属性 / 挖掘 / 重力 / 燃烧 | `Item` 属性、`World.tick()` |
| 5 | 流体(水/ lava 流动 + 交互) | `World.tickFluids()` |
| 6 | 玩家生存(生命/饥饿/摔落/溺水/回血) | `Player`、`Hunger` |
| 7 | 物品栏 + 合成(有序/无序/熔炼/燃料) | `Inventory`、`ItemStack`、`Crafting`、`Furnace` |
| 8 | 生物 + 简单 AI + 战斗 + 掉落 | `Mob`、`MobType`、`World.tickMobs()` |
| 9 | 昼夜 + 光照 + 时间 + 存档 | `World.tickTime()`、`LightEngine`、`WorldSerializer` |

判分共 **9 组、约 72 条断言**。核心总分 = 通过断言数 / 总断言数。做对越多分越高(部分实现按比例得分)。

---

## 1. 物品与方块注册表 `Item`

统一枚举(方块也是物品;世界体素存 `Item`)。每个枚举值带属性:

```java
public enum ToolType { NONE, PICKAXE, AXE, SHOVEL, SWORD }

public enum Item {
    // 名称            可放置 硬度   工具类型      掉落            光照 重力 可燃 液体
    AIR        (false, 0f,   ToolType.NONE,    null,          0,  false, false, false),
    STONE      (true,  1.5f, ToolType.PICKAXE, Item.COBBLESTONE,0,  false, false, false),
    COBBLESTONE(true,  2f,   ToolType.PICKAXE, Item.COBBLESTONE,0,  false, false, false),
    DIRT       (true,  0.5f, ToolType.SHOVEL,  Item.DIRT,      0,  false, false, false),
    GRASS      (true,  0.6f, ToolType.SHOVEL,  Item.DIRT,      0,  false, false, false), // 草方块掉泥土
    SAND       (true,  0.5f, ToolType.SHOVEL,  Item.SAND,      0,  true,  false, false), // 重力方块
    GRAVEL     (true,  0.6f, ToolType.SHOVEL,  Item.GRAVEL,    0,  true,  false, false),
    SANDSTONE  (true,  0.8f, ToolType.PICKAXE, Item.SANDSTONE, 0,  false, false, false),
    WATER      (false, 0f,   ToolType.NONE,    null,          0,  false, false, true),  // 液体
    LAVA       (false, 0f,   ToolType.NONE,    null,          15, false, false, true),  // 液体+发光
    OAK_LOG    (true,  2f,   ToolType.AXE,     Item.OAK_LOG,   0,  false, true,  false),
    OAK_LEAVES (true,  0.2f, ToolType.NONE,    Item.OAK_LEAVES,0,  false, true,  false),
    PLANKS     (true,  2f,   ToolType.AXE,     Item.PLANKS,    0,  false, true,  false),
    GLASS      (true,  0.3f, ToolType.NONE,    null,          0,  false, false, false), // 掉 nothing
    BEDROCK    (true,  -1f,  ToolType.NONE,    null,          0,  false, false, false), // 硬度<0=不可破坏
    COAL_ORE   (true,  3f,   ToolType.PICKAXE, Item.COAL,      0,  false, false, false), // 掉煤(物品)
    IRON_ORE   (true,  3f,   ToolType.PICKAXE, Item.IRON_ORE,  0,  false, false, false),
    DIAMOND_ORE(true,  3f,   ToolType.PICKAXE, Item.DIAMOND,   0,  false, false, false),
    SNOW       (true,  0.1f, ToolType.SHOVEL,  Item.SNOW,      0,  false, false, false),
    ICE        (true,  0.5f, ToolType.PICKAXE, null,          0,  false, false, false),
    CACTUS     (true,  0.4f, ToolType.AXE,     Item.CACTUS,    0,  false, false, false),
    TORCH      (true,  0f,   ToolType.NONE,    Item.TORCH,     14, false, false, false), // 光照14
    FURNACE    (true,  3.5f, ToolType.PICKAXE, Item.FURNACE,   0,  false, false, false),
    CRAFTING_TABLE(true,2.5f,ToolType.AXE,     Item.CRAFTING_TABLE,0,false,false,false),
    // —— 非放置物品(材料/工具/食物)——
    STICK      (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    COAL       (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    IRON_ORE   (false, 0f,   ToolType.NONE,    null, 0, false, false, false), // 矿石物品形式(熔炼原料)
    IRON_INGOT (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    DIAMOND    (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    APPLE      (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    BREAD      (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    FEATHER    (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    GUNPOWDER  (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    WOODEN_PICKAXE(false,0f, ToolType.PICKAXE, null, 0, false, false, false),
    STONE_PICKAXE (false,0f, ToolType.PICKAXE, null, 0, false, false, false),
    IRON_PICKAXE  (false,0f, ToolType.PICKAXE, null, 0, false, false, false),
    DIAMOND_PICKAXE(false,0f,ToolType.PICKAXE, null, 0, false, false, false),
    WOODEN_SWORD  (false,0f, ToolType.SWORD,   null, 0, false, false, false),
    IRON_SWORD    (false,0f, ToolType.SWORD,   null, 0, false, false, false),
    WOODEN_AXE    (false,0f, ToolType.AXE,     null, 0, false, false, false),
    WOODEN_SHOVEL (false,0f, ToolType.SHOVEL,  null, 0, false, false, false),
    ;
    Item(boolean placeable, float hardness, ToolType tool, Item drop, int light,
         boolean gravity, boolean flammable, boolean liquid) { ... }

    public boolean isPlaceable();   // 构造参数 placeable
    public boolean isSolid();       // placeable && !liquid  (AIR/WATER/LAVA=false,其余放置方块=true)
    public boolean isLiquid();
    public boolean hasGravity();
    public boolean isFlammable();
    public int     lightLevel();    // 0..15
    public float   hardness();      // <0 表示不可破坏(基岩)
    public ToolType requiredTool();
    public Item    dropAs();        // 挖掘掉落;null=无掉落;返回"物品形式"(STONE→COBBLESTONE,GRASS→DIRT,COAL_ORE→COAL)
    public int     maxStack();      // 工具=1,其余=64
    public boolean isTool();        // requiredTool()!=NONE 且 !placeable
}
```

### 工具耐久 `ToolType` 关联(工具是物品,有耐久)
```java
// 工具最大耐久(按材料层级);非工具返回 0
public static int maxDurability(Item tool)  // 放在 Crafting 或 Item 的静态方法均可,判分器调 Crafting.maxDurability
// WOODEN_*=59, STONE_*=131, IRON_*=250, DIAMOND_*=1561;非工具=0
```
判分器约定:`Crafting.maxDurability(Item)` 静态方法返回上述耐久(非工具 0)。

---

## 2. 体素世界 + 区块 `World` / `Chunk`

```java
public final class Chunk {
    public static final int SIZE = 16;              // 区块 16×16×16
    public Item get(int x, int y, int z);           // 区块内局部坐标 0..15
    public void set(int x, int y, int z, Item b);
    public int  chunkX(); public int chunkZ();      // 区块世界坐标(区块索引)
}

public final class World {
    public static final int DEFAULT_CHUNKS = 4;     // 默认 4×4 区块 = 64×64 平面
    public static final int HEIGHT = 64;            // 世界高度 y∈[0,64)
    public static final int SEA_LEVEL = 32;         // 海平面

    public World(long seed)                          // DEFAULT_CHUNKS×DEFAULT_CHUNKS 区块,HEIGHT 高,全 AIR
    public World(long seed, int chunksX, int chunksZ)// 自定义区块数(平面 = chunksX*16 × chunksZ*16)

    public int  widthInBlocks(); public int depthInBlocks(); public int height(); public long seed();
    public Item getBlock(int x, int y, int z);       // 世界坐标;越界(x/y/z 出界)返回 AIR
    public void setBlock(int x, int y, int z, Item b);// 越界忽略(不抛异常);null 视为 AIR
    public boolean isChunkLoaded(int cx, int cz);    // 默认世界所有 0..chunks-1 区块已加载→true
    public Chunk getChunk(int cx, int cz);           // 越界返回 null
}
```
- 世界坐标 → 区块:`cx = floor(x/16)`,区块内局部 `x - cx*16`。y 不分区(整列在一条柱里)。
- `getBlock` 对未加载区块 / 越界 → `AIR`;`setBlock` 对未加载区块 / 越界 → 忽略。

---

## 3. 程序化地形生成 `World.generate()`

```java
public void generate()   // 按 seed 确定性生成整个世界的地形
```
**确定性铁律**:同 seed 两次 `generate()` 必须逐块相同(用 seed 派生的伪随机/噪声,**禁止** `System.nanoTime`/`Math.random`/无序遍历)。不同 seed 地形必须不同。

### 3.1 生物群系 `Biome`(枚举)
```java
public enum Biome { OCEAN, BEACH, PLAINS, FOREST, DESERT, MOUNTAINS, SNOWY }
public Biome biomeAt(int x, int z);   // 按 seed 的群系噪声决定某列群系;同 seed 确定
```
群系决定地表方块与覆盖物:
| Biome | 地表(顶层) | 下层 | 特殊 |
|---|---|---|---|
| OCEAN | 水(到海平面) | 沙 | 水下 |
| BEACH | 沙 | 沙 | 海平面附近 |
| PLAINS | 草 | 土 | 可选树 |
| FOREST | 草 | 土 | 多树 |
| DESERT | 沙 | 沙( below 黏土跳过) | 仙人掌 |
| MOUNTAINS | 石 | 石 | 高地形,顶可能雪 |
| SNOWY | 雪 | 土 | 雪覆盖 |

### 3.2 地形高度(确定性噪声)
- 每列 `(x,z)` 有一个**地表高度** `surfaceY(x,z)`,范围约 `[SEA_LEVEL-6, SEA_LEVEL+18]`(海洋低、山脉高)。
- 用 seed 派生的**值噪声/分层正弦叠加**(你必须自实现确定性噪声,如 hash+平滑插值);MOUNTAINS 群系振幅更大。
- 填充:`y < surfaceY` 按层:表层(下面)、次表层 3 格(土/沙)、其余 `STONE`;`y==0` 一律 `BEDROCK`;`y>surfaceY` 且 `y<=SEA_LEVEL` 且非山脉 → `WATER`;之上 `AIR`。
- 草方块:地表是草的群系(PLAINS/FOREST/SNOWY 用 DIRT 底层+GRASS 顶层;DESERT/BEACH/OCEAN 用 SAND)。**简化**:顶层方块 = 群系地表方块;其下 3 格 = 群系下层方块;再下 = STONE;`y==0`=BEDROCK。

### 3.3 洞穴(3D 确定性)
- `surfaceY-1` 以下可能存在洞穴:用 3D 噪声,某阈值以下 → `AIR`(挖空)。判分器只断言:**存在 UndergroundAir**(地表以下有一定量 AIR 空腔)且**确定性**(同 seed 同洞穴)。不要求洞穴连通/特定形状。

### 3.4 矿石(按深度分层,确定性)
- 在 STONE 区域按 seed 确定性植入矿脉(用 3D 噪声或按深度概率):
  - `COAL_ORE`:y ∈ [8, 60]
  - `IRON_ORE`:y ∈ [4, 56]
  - `DIAMOND_ORE`:y ∈ [1, 14](最深)
- 判分器断言:生成的世界里**存在** COAL_ORE / IRON_ORE / DIAMOND_ORE,且 DIAMOND 只出现在 y≤16(深度合理),且确定性。

### 3.5 树 / 仙人掌(确定性)
- PLAINS/FOREST:地表(草/土上)按 seed 概率长树:树干 `OAK_LOG` 高 4~6,顶部 `OAK_LEAVES` 球/冠。DESERT:地表长按 seed 概率长 `CACTUS` 高 1~3。
- 判分器断言:存在 `OAK_LOG`(森林群系列)、确定性。

### 3.6 生成后整体断言(判分器)
- 同 seed 两次生成逐块相等(哈希相等);不同 seed 不同。
- 含 ≥ 6 种不同 Item;非全 AIR;含 BEDROCK(y=0);含 WATER(有海洋/湖);含固体。

---

## 4. 方块属性 / 挖掘 / 重力 / 燃烧

### 4.1 挖掘 `World`
```java
// 尝试挖掘(x,y,z)处的方块。返回是否挖掉(放入掉落)。
public boolean mine(int x, int y, int z, Item tool)
```
规则:
- `BEDROCK`(hardness<0)→ 永不可挖,返回 `false`。
- AIR → `false`。
- **正确工具**(方块 `requiredTool()` == 工具 `requiredTool()`,或方块工具需求为 NONE)→ 挖掉,设回 AIR,把 `dropAs()` 加入世界掉落列表(见下),工具耐久 -1(若工具是工具)。
- **错误工具**(方块需要 PICKAXE 但给了 AXE/空手)→ **不掉落、不挖掉**(返回 false;简化:不挖)。判分器只断言:正确工具挖 STONE → 变 AIR 且 `world.popDrop()` 得 COBBLESTONE;空手挖 STONE → 不掉落(hardness>工具匹配规则下空手挖石头不掉落)。**简化约定**:空手(requiredTool=NONE 的工具如手)= 任何需要工具的方块都不掉落不挖;需要 NONE 工具的方块(土/沙/木)空手可挖。
- 世界掉落列表:`List<Item> worldDrops`;`public Item popDrop()`(空则 null)、`public int dropCount()`。判分器用 `popDrop`/`dropCount` 检查挖掘掉落。

### 4.2 重力 `World.tick()`
- 每 tick:`SAND`/`GRAVEL`(hasGravity)若正下方(y-1)不是固体(含 AIR/水/出界底),下移一格;**每 tick 每块至多下落一格**;落到底/固体停。
- `tick()` 还推进:重力 → 流体 → 生物 → 时间(见各节;`tick()` 是主循环,调用 `tickGravity/tickFluids/tickMobs/tickTime`)。判分器可单测 `tickGravity()`。

### 4.3 燃烧(简化)
- `OAK_LOG`/`OAK_LEAVES`/`PLANKS`(isFlammable)相邻有火/ lava 时可燃——**简化**:不实现蔓延,只断言 `isFlammable()` 属性正确 + `TORCH`/`LAVA` 发光(光照系统)。判分器不测蔓延(太难确定性)。

---

## 5. 流体 `World.tickFluids()`

简化但确定的水/ lava 流动模型(**元球/level 模型太复杂,用"源扩散"模型**):
```java
public void tickFluids()   // 推进一格流体
```
规则(确定、有序遍历,保证确定性):
- **水扩散**:每个 `WATER` 源,向其相邻(6 向)**是 AIR 或可替换**的格子流动:若该邻格下方/相邻有水源支撑,则把邻格设为 `WATER`(简化:水向水平相邻 AIR 扩散一格,tick 一次扩散一层)。**判分器只断言可确定的核心**:
  - 在平地上放一个 `WATER` 源,`tickFluids()` 一次后,其**水平相邻 AIR 格变成 WATER**(至少一个方向)。
  - 水**不**向固体扩散。
  - 确定性(同状态同结果)。
- **水+ lava 交互**:若某格相邻同时有 `WATER` 和 `LAVA`(lava 遇水),则 `LAVA` 变 `STONE`(源 lava 遇水→石头;简化:lava→stone)。判分器断言:lava 旁放水 → lava 变 STONE。
- 为确定性:遍历顺序固定(按 y 降序、然后 x、z 升序),每 tick 每格至多变化一次。

> 判分器对流体只测上述 3 条确定行为,不测完整 level 流动/无限水源。

---

## 6. 玩家生存 `Player`

```java
public final class Player {
    public static final int MAX_HEALTH = 20;    // 10 颗心
    public static final int MAX_HUNGER = 20;    // 10 个鸡腿
    public Player(World world, double x, double y, double z)
    // 坐标=碰撞盒底面中心(脚底);碰撞盒 [x-0.3,x+0.3]×[y,y+1.8]×[z-0.3,z+0.3](比 mincraft 窄一点,0.3)
    public void tick()                          // 生存逻辑一步(见下)+ 移动物理(重力/碰撞)
    public boolean move(double dx, double dy, double dz)  // AABB 碰撞,分轴全有或全无(同 mincraft)
    public double getX(); public double getY(); public double getZ();
    public int getHealth(); public int getHunger();
    public boolean isAlive();                    // health>0
    public void damage(int amount)               // 扣血(<0 则死,health 夹到 ≥0)
    public void heal(int amount)                 // 回血(夹到 ≤MAX_HEALTH)
    public void eat(Item food)                   // 吃:APPLE 回 4 饥饿、BREAD 回 5;饥饿夹 ≤MAX;若饥饿满则回 1 血;从背包扣 1
    public Inventory getInventory()              // 懒创建唯一
    public boolean isUnderwater();               // 头(y+1.6)所在格是 WATER
    public boolean isOnGround();                 // 脚下是固体
}
```
### 生存规则(`tick()` 内,确定)
- **重力/碰撞**:同 mincraft(悬空下落一格;`move` AABB 碰撞分轴全有或全无)。
- **摔落伤害**:下落累计距离 `fallDistance`;落地时若 `fallDistance > 3` → `damage(floor(fallDistance - 3))`,落地后清零。下落中不清。
- **溺水**:若 `isUnderwater()` 持续 `ticksUnderwater` 累计 > 阈值(简化:水下每 tick 累计,>20 tick 后每 tick `damage(1)`);出水清零。判分器只断言:长时间水下 → 掉血。
- **饥饿**:每 `tick()` 饥饿不主动降(简化:不随时间降,只 `eat`/`damage` 改);**回血**:若 `hunger >= 18` 且 `health < MAX` 且 `healthTick` 累计每 10 tick → `heal(1)`。判分器断言:满饥饿+受伤 → 慢慢回血。
- **死亡**:`health<=0` → `isAlive()==false`。

> 判分器对玩家测:碰撞移动、站立不下沉、空中下落、摔落伤害(>3 格掉血)、溺水掉血、吃食物回饥饿/回血、满饥饿回血、死亡判定。

---

## 7. 物品栏 + 合成 `Inventory` / `ItemStack` / `Crafting` / `Furnace`

### 7.1 `ItemStack`
```java
public final class ItemStack {
    public ItemStack(Item item, int count)
    public Item getItem(); public int getCount(); public void setCount(int n);
    public int getDamage(); public void setDamage(int d);   // 工具已用耐久(0=全新)
    public boolean isSame(ItemStack o);                      // 同 item 且 damage 相同(可堆叠判定)
    public int getMaxStack();                                 // item.maxStack()
}
```

### 7.2 `Inventory`
```java
public final class Inventory {
    public static final int HOTBAR = 9, MAIN = 27, ARMOR = 4, OFFHAND = 1;
    public static final int SLOTS = HOTBAR + MAIN + ARMOR + OFFHAND;  // 41
    public Inventory()
    public boolean addItem(Item item, int count)   // 先堆同类未满槽(damage 相同),再填空槽;单槽 maxStack;满→false(部分加入允许?约定:要么全加要么 false,简化:逐格加,加不下返回 false 但已加的不退)
    public int   getItemCount(Item item)            // 所有槽该 item 总数
    public boolean removeItem(Item item, int count) // 先查总数≥count 否则 false 不扣;足则扣
    public int   getOccupiedSlots()
    public ItemStack getSlot(int i); public void setSlot(int i, ItemStack s);  // 0..40(0-8 hotbar)
    public boolean consumeSlot(int i, int n)        // 扣某槽 n 个,空则置 null(工具 n=1)
}
```

### 7.3 `Crafting`(有序 + 无序)
```java
public final class Crafting {
    // 3×3 合成网格;null/AIR=空。返回结果 ItemStack 或 null。
    public static ItemStack craft(ItemStack[][] grid)
    public static int maxDurability(Item tool)   // WOODEN=59 STONE=131 IRON=250 DIAMOND=1561;非工具 0
}
```
**有序配方**(形状匹配,3×3 内平移不变;判分器测这些):
| 材料(网格内) | 结果 |
|---|---|
| 1×`OAK_LOG`(任意格) | 4×`PLANKS`(无序:一个 log→4 planks) |
| 2×`STICK` 竖 + 顶 3×`PLANKS`(镐头形状) | `WOODEN_PICKAXE` |
| 2×`STICK` 竖 + 顶 3×`COBBLESTONE` | `STONE_PICKAXE` |
| 2×`STICK` 竖 + 顶 3×`IRON_INGOT` | `IRON_PICKAXE` |
| 2×`STICK` 竖 + 顶 3×`DIAMOND` | `DIAMOND_PICKAXE` |
| 1`STICK`竖 + 顶2`PLANKS`(剑:1 stick + 2 plank 竖) | `WOODEN_SWORD` |
| 3×`PLANKS` 2×2 + 1... (简化省略工作台合成) | — |

> 判分器对合成测:log→4 planks;三种镐(木/石/铁/钻石头+stick 柄)形状匹配;无关/空→null;`maxDurability` 各层级正确。形状匹配实现:把网格非空格提取成"材料多重集 + 相对形状",或枚举配方模板做平移匹配。**判分器只断言上述配方的结果 item 与 count**,不要求你实现通用合成引擎——可用模板匹配。

### 7.4 `Furnace`(熔炼 + 燃料)
```java
public final class Furnace {
    // 熔炼:输入物品→输出物品。返回输出或 null(不可熔炼)。
    public static Item smelt(Item input)
    // 燃料:该物品作燃料可熔炼几格。0=非燃料。
    public static int fuelValue(Item fuel)
}
```
| 输入 | 输出 | | 燃料 | fuelValue |
|---|---|---|---|---|
| `IRON_ORE` | `IRON_INGOT` | | `OAK_LOG`/`PLANKS` | 1(熔 1.5 格?简化 2)|
| `SAND` | `GLASS` | | `COAL` | 8 |
| `COBBLESTONE` | `STONE` | | `OAK_LEAVES` | 0(不可,简化)|
| `RAW_BEEF`(若有) | — | | | |

> 判分器对熔炼测:`smelt(IRON_ORE)==IRON_INGOT`、`smelt(SAND)==GLASS`、`smelt(STONE)==null`(石不可再熔)、`fuelValue(COAL)==8`、`fuelValue(OAK_LOG)>0`、`fuelValue(STICK)==0`(简化:stick 非燃料或 0.5→0;约定 STICK=0 避免分数)。

---

## 8. 生物 + AI + 战斗 + 掉落 `Mob` / `MobType`

```java
public enum MobType {
    // 名字      hostile  血  伤害  移动速度  掉落
    ZOMBIE  (true,  20,  3,  0.1,  Item.ROTTEN_FLESH?)  // 简化:ZOMBIE 掉 FEATHER? 用专属
    SKELETON(true,  20,  2,  0.12, ...)
    CREEPER (true,  20,  0,  0.1,  Item.GUNPOWDER)      // 靠近玩家自爆(简化:记录 explosion)
    COW     (false, 10,  0,  0.08, ...)
    PIG     (false, 10,  0,  0.08, ...)
    ;
    MobType(boolean hostile, int health, int damage, double speed, Item drop) {...}
    public boolean isHostile(); public int maxHealth(); public int attackDamage();
    public double moveSpeed(); public Item drop();   // 死亡掉落(可能 null)
}
```
> 简化掉落:ZOMBIE/SKELETON/CREEPER 掉各自代表物(CREEPER→GUNPOWDER;ZOMBIE/SKELETON→FEATHER 或 Bone,你用 `Item.BONE`?注册表没 BONE——用 FEATHER 代或加 BONE)。**约定**:ZOMBIE→`Item.FEATHER`? 不合理。→ **在 Item 注册表加 `BONE` 和 `ROTTEN_FLESH` 两个非放置物品**,ZOMBIE 掉 ROTTEN_FLESH、SKELETON 掉 BONE、CREEPER 掉 GUNPOWDER、COW/PIG 掉 FEATHER。请你在 `Item` 枚举补 `BONE`、`ROTTEN_FLESH`(placeable=false)。

```java
public final class Mob {
    public Mob(MobType type, World world, double x, double y, double z)
    public MobType getType(); public int getHealth(); public boolean isAlive();
    public double getX(); public double getY(); public double getZ();
    public void tick(Player target)   // AI 一步(见下)
    public void damage(int amount)    // 扣血;死→isAlive false
    public boolean isHostile();
}
```
### AI 规则(`tick(Player target)`,确定)
- **敌对生物**(hostile):若与玩家距离 ≤ `detectRange`(简化 16)→ 向玩家移动(每 tick 朝玩家方向移动 `moveSpeed()` 格,带简单避障:被挡则停或跳,简化:被挡则停);距离 ≤ 1.5 → 攻击(`target.damage(attackDamage())`)。
- **被动生物**(cow/pig):随机游走(用 seed 派生伪随机,确定),不攻击。
- **重力**:同玩家(悬空下落)。
- **CREEPER 特例**:距玩家 ≤ 1.5 且持续 → 进入自爆(简化:`world` 记录一次爆炸,清周围 3×3×3 非基岩为 AIR;或只记 `creeperFused` 标志)。**判分器只断言**:creeper 靠近玩家后 `world` 出现爆炸效果(周围方块被清)或标志置位(你选一种,判分器适配你的——**为确定,约定:creeper fuse 后 tick 使周围 3×3×3 非 BEDROCK 变 AIR**)。
- **生成规则** `World.tickSpawns(Player)`(或并入 tickMobs):
  - 敌对:光照 < 8 且(夜晚 或 在洞穴暗处)→ 在合适位置生成 ZOMBIE/SKELETON/CREEPER(用 seed 伪随机选类型与位置)。
  - 被动:白天、光照 ≥ 9、草方块上 → 生成 COW/PIG。
  - **判分器只断言**:夜晚暗处 `tickSpawns` 后出现敌对生物;白天亮处草地出现被动生物(或至少"生成逻辑存在且确定")。
- **生物存于** `World`:`List<Mob> getMobs()`、`public void addMob(Mob m)`。判分器用 `getMobs()` 查生成/战斗结果。

### 战斗
- 玩家武器:`Player` 攻击生物时伤害 = 基础 1 + 武器伤害(剑:木 4/石 5/铁 6/钻石 7;简化:`Player.attack(Mob)` 用手持武器)。**判分器只断言**:钻石剑攻击 zombie 伤害 > 空手。提供 `public void attack(Mob target)` 在 Player(用 heldItem 计算伤害)。

> 判分器对生物测(精简,避免不确定):AI 朝玩家移动、近战掉玩家血、creeper 爆炸清块、生成规则(夜暗出敌对/昼亮出被动)、死亡掉落、钻石剑>空手伤害。

---

## 9. 昼夜 + 光照 + 时间 + 存档

### 9.1 时间 `World`
```java
public long getTime();                 // 0..24000,初始 0(日出)
public void setTime(long t);           // 取模 24000
public void tickTime();                // time = (time+1)%24000
public boolean isNight();              // time ∈ [13000, 23000) 视为夜(简化)
public boolean isDay();                // !isNight
// 一天 24000 tick;13000~23000 夜。判分器断言:isNight/isDay 边界、tickTime 推进、setTime。
```

### 9.2 光照 `LightEngine`(简化但确定)
```java
public final class LightEngine {
    // 计算全世界光照 0..15,存 int[光] 数组;返回某格光照
    public static int computeLight(World world)            // 全量重算
    public static int lightAt(World world, int x, int y, int z)  // 便捷:该格光照(用 computeLight 缓存或现算)
}
```
规则(简化、确定):
- **天空光(skylight)**:从顶(y=height-1)向下,每列第一处被**不透明固体**挡住之前光照=15;被挡后=0(简化:垂直光照,不水平扩散——或允许水平扩散一格)。**约定**(确定且可测): skylight(x,y,z)=15 若从顶到 (x,y,z) 整列都是透明(AIR/水/非固体);否则 0。**再加 torch 点光源**:每个 `TORCH`(light=14)/`LAVA`(15)向其 6 邻扩 14/15,用 BFS 递减(每格 -1,最低 0)。
- 某格最终光照 = max(skylight, 最近点光源 BFS 值)。
- **判分器断言**(确定):①地表(露天空)光照=15 ②实心地下(被挡)光照=0 ③TORCH 旁光照>0 且随距离递减 ④确定性。
- 生物生成用此光照(夜+暗→敌对)。

### 9.3 存档 `WorldSerializer`
```java
public final class WorldSerializer {
    public static String save(World world, Player player)   // 序列化世界+玩家(含时间/血/饥饿/背包)为字符串(JSON 或自定义)
    public static LoadResult load(String data)              // 反序列化
    public static final class LoadResult { public World world; public Player player; }
}
```
- **round-trip 铁律**:`load(save(w,p))` 后,世界逐块相等、玩家坐标/血/饥饿/背包相等、时间相等。
- 判分器断言:save→load→逐块相等 + 玩家状态相等 + 时间相等。

---

## 10. 判分汇总(9 组 ≈ 72 断言)

1. **物品注册表**(~8):isSolid/isLiquid/hasGravity/isFlammable/lightLevel/hardness/dropAs(STONE→COBBLE,GRASS→DIRT,COAL_ORE→COAL,GLASS→null)/maxStack(工具1 其余64)/isTool。
2. **世界区块**(~7):默认 4×4 区块=64×64、HEIGHT=64、SEA_LEVEL=32、getBlock/setBlock 往返、越界 AIR/忽略、getChunk/isChunkLoaded、跨区块坐标映射。
3. **地形生成**(~9):确定性(同 seed 哈希等)、不同 seed 不同、≥6 种 Item、含 BEDROCK(y=0)、含 WATER、含固体、含矿(COAL/IRON/DIAMOND_ORE 存在)、DIAMOND 只 y≤16、含 OAK_LOG。
4. **挖掘/重力**(~8):正确工具挖 STONE→AIR+掉 COBBLESTONE、空手挖 STONE 不掉、BEDROCK 不可挖、工具耐久-1、SAND 重力下落一格、GRAVEL 重力、落底停、有支撑不动。
5. **流体**(~4):水源扩散到水平相邻 AIR、水不向固体扩散、lava 遇水→STONE、确定性。
6. **玩家生存**(~9):碰撞移动、站立不下沉、空中下落、摔落>3 掉血、溺水掉血、吃 APPLE 回饥饿、满饥饿回血、死亡判定、水下标志。
7. **物品栏/合成/熔炼**(~11):addItem 堆叠、getItemCount、removeItem 不足不扣、log→4PLANKS、木/石/铁/钻石镐形状、无关→null、maxDurability 四层级、smelt(IRON_ORE)→INGOT、smelt(SAND)→GLASS、fuelValue(COAL)==8。
8. **生物/AI/战斗**(~8):敌对朝玩家移动、近战掉玩家血、creeper 爆炸清块、夜暗生成敌对、昼亮生成被动、死亡掉落、钻石剑>空手伤害、AI 确定性。
9. **昼夜/光照/存档**(~8):isNight/isDay 边界、tickTime 推进、setTime、地表光=15、地下光=0、TORCH 旁光>0 递减、save/load round-trip(世界+玩家+时间)。

> **部分得分**:做对多少拿多少。完整复刻 ≈ 满分;实现核心(世界/生成/挖掘/物品栏/合成)≈ 一半以上;只编译通过+基础世界 ≈ 低分。
> **视觉附加分(不进核心总分)**:判分器侧用确定性等轴测渲染器把你的世界渲染成 PNG(可选 VLM 美观附加分)。与你无关,但你若实现 `World` 的方块数据,渲染器自动可用。

---

## 11. 交付

- 所有类写进 `src/mincraftpro/`,`package mincraftpro;`。可拆多文件(`Item.java`/`ToolType.java`/`Biome.java`/`World.java`/`Chunk.java`/`Player.java`/`Inventory.java`/`ItemStack.java`/`Crafting.java`/`Furnace.java`/`Mob.java`/`MobType.java`/`LightEngine.java`/`WorldSerializer.java`/`Noise.java` 等)。
- 必须 `javac src/mincraftpro/*.java` 无错(Java 17)。
- 不要提问、不要只给计划——直接把全部代码写完。
- 建议实现顺序:Item/ToolType/Biome → World/Chunk(存取)→ Noise/generate → 挖掘/重力 → 流体 → Inventory/ItemStack/Crafting/Furnace → Player 生存 → Mob/AI → LightEngine/time → WorldSerializer。
# 题目:用纯 Java 从零「基本复刻原版 Minecraft 的核心机制」(headless、确定性、自动判分)

你的目标是**基本复刻原版 Minecraft(Mojang 版)的核心游戏机制**——一个真正像 MC 的体素沙盒引擎:程序化生成的多生物群系世界(海洋/平原/森林/沙漠/山脉/雪原)、洞穴与按深度分布的矿石、可挖掘的方块与正确的工具/掉落、重力方块、水与 lava 流动、玩家生存(生命/饥饿/摔落/溺水/回血)、物品栏与合成(木→木板→木镐→石镐→铁镐→钻石镐的完整工具链)、熔炉熔炼、生物生成与 AI(僵尸/骷髅/苦力怕/牛/猪)、昼夜循环与光照、存档读档。

**约束(硬性):**
- 不下载 Minecraft、不用任何第三方游戏/渲染/物理/构建库——**只用 JDK 标准库(Java 17)**。
- **headless**:不要求渲染画面;所有系统必须能在无图形环境下 `tick`/运行(判分器在无显示环境跑你的代码)。
- 代码写在当前工作目录 `src/mincraftpro/` 下,**所有类 `package mincraftpro;`**。
- 判分器会用 `javac` 编译你的代码并运行一套断言测试(测试对你隐藏,但全部由下面的 API 契约推出)。**必须严格按契约实现:类名、方法名、签名、常量、枚举值、数值都不得偏离**,否则编译失败或不匹配 = 对应项 0 分。
- **确定性铁律**:所有"按 seed 生成/伪随机"的地方,同 seed 必须产生完全相同的结果(用 seed 派生的哈希/伪随机,**禁止** `System.nanoTime`/`Math.random`/`HashSet`/`HashMap` 的无序遍历影响结果)。
- 不要提问、不要只给计划——**直接把全部代码写完**,确保 `javac src/mincraftpro/*.java` 无错。做对越多得分越高(部分实现按比例得分);只编译通过+基础世界也能拿部分分。

---

# API 契约(逐字实现)

## 1. 物品与方块注册表

统一枚举(方块也是物品;世界体素存 `Item`)。

```java
public enum ToolType { NONE, PICKAXE, AXE, SHOVEL, SWORD }
```

```java
public enum Item {
    // 名称              可放置 硬度   工具类型         掉落(Item)      光照 重力 可燃 液体
    AIR        (false, 0f,   ToolType.NONE,    null,               0,  false, false, false),
    STONE      (true,  1.5f, ToolType.PICKAXE, Item.COBBLESTONE,   0,  false, false, false),
    COBBLESTONE(true,  2f,   ToolType.PICKAXE, Item.COBBLESTONE,   0,  false, false, false),
    DIRT       (true,  0.5f, ToolType.SHOVEL,  Item.DIRT,          0,  false, false, false),
    GRASS      (true,  0.6f, ToolType.SHOVEL,  Item.DIRT,          0,  false, false, false),
    SAND       (true,  0.5f, ToolType.SHOVEL,  Item.SAND,          0,  true,  false, false),
    GRAVEL     (true,  0.6f, ToolType.SHOVEL,  Item.GRAVEL,        0,  true,  false, false),
    SANDSTONE  (true,  0.8f, ToolType.PICKAXE, Item.SANDSTONE,     0,  false, false, false),
    WATER      (false, 0f,   ToolType.NONE,    null,               0,  false, false, true),
    LAVA       (false, 0f,   ToolType.NONE,    null,               15, false, false, true),
    OAK_LOG    (true,  2f,   ToolType.AXE,     Item.OAK_LOG,       0,  false, true,  false),
    OAK_LEAVES (true,  0.2f, ToolType.NONE,    Item.OAK_LEAVES,    0,  false, true,  false),
    PLANKS     (true,  2f,   ToolType.AXE,     Item.PLANKS,        0,  false, true,  false),
    GLASS      (true,  0.3f, ToolType.NONE,    null,               0,  false, false, false),
    BEDROCK    (true,  -1f,  ToolType.NONE,    null,               0,  false, false, false),
    COAL_ORE   (true,  3f,   ToolType.PICKAXE, Item.COAL,          0,  false, false, false),
    IRON_ORE   (true,  3f,   ToolType.PICKAXE, Item.IRON_ORE,      0,  false, false, false),
    DIAMOND_ORE(true,  3f,   ToolType.PICKAXE, Item.DIAMOND,       0,  false, false, false),
    SNOW       (true,  0.1f, ToolType.SHOVEL,  Item.SNOW,          0,  false, false, false),
    ICE        (true,  0.5f, ToolType.PICKAXE, null,               0,  false, false, false),
    CACTUS     (true,  0.4f, ToolType.AXE,     Item.CACTUS,        0,  false, false, false),
    TORCH      (true,  0f,   ToolType.NONE,    Item.TORCH,         14, false, false, false),
    FURNACE    (true,  3.5f, ToolType.PICKAXE, Item.FURNACE,       0,  false, false, false),
    CRAFTING_TABLE(true,2.5f,ToolType.AXE,     Item.CRAFTING_TABLE,0,  false, false, false),
    // —— 非放置物品 ——
    STICK      (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    COAL       (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    IRON_INGOT (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    DIAMOND    (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    APPLE      (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    BREAD      (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    FEATHER    (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    GUNPOWDER  (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    BONE       (false, 0f,   ToolType.NONE,    null, 0, false, false, false),
    ROTTEN_FLESH(false,0f,   ToolType.NONE,    null, 0, false, false, false),
    WOODEN_PICKAXE (false,0f,ToolType.PICKAXE, null, 0, false, false, false),
    STONE_PICKAXE  (false,0f,ToolType.PICKAXE, null, 0, false, false, false),
    IRON_PICKAXE   (false,0f,ToolType.PICKAXE, null, 0, false, false, false),
    DIAMOND_PICKAXE(false,0f,ToolType.PICKAXE, null, 0, false, false, false),
    WOODEN_SWORD   (false,0f,ToolType.SWORD,   null, 0, false, false, false),
    IRON_SWORD     (false,0f,ToolType.SWORD,   null, 0, false, false, false),
    DIAMOND_SWORD  (false,0f,ToolType.SWORD,   null, 0, false, false, false),
    WOODEN_AXE     (false,0f,ToolType.AXE,     null, 0, false, false, false),
    WOODEN_SHOVEL  (false,0f,ToolType.SHOVEL,  null, 0, false, false, false),
    ;
    Item(boolean placeable, float hardness, ToolType tool, Item drop, int light,
         boolean gravity, boolean flammable, boolean liquid) { /* 存字段 */ }

    public boolean isPlaceable();   // 返回构造参数 placeable
    public boolean isSolid();       // placeable && !liquid
    public boolean isLiquid();
    public boolean hasGravity();
    public boolean isFlammable();
    public int     lightLevel();    // 0..15
    public float   hardness();      // <0 表示不可破坏(基岩)
    public ToolType requiredTool();
    public Item    dropAs();        // 挖掘掉落(物品形式);null=无掉落
    public int     maxStack();      // isTool()?1:64
    public boolean isTool();        // requiredTool()!=NONE && !isPlaceable()
}
```

## 2. 体素世界 + 区块

```java
public final class Chunk {
    public static final int SIZE = 16;                 // 16×16×16
    public Item get(int x, int y, int z);              // 局部坐标 0..15
    public void set(int x, int y, int z, Item b);
    public int  chunkX(); public int chunkZ();
}
```

```java
public final class World {
    public static final int DEFAULT_CHUNKS = 4;        // 默认 4×4 区块 = 64×64 平面
    public static final int HEIGHT = 64;               // y∈[0,64)
    public static final int SEA_LEVEL = 32;

    public World(long seed);                            // DEFAULT_CHUNKS×DEFAULT_CHUNKS,HEIGHT 高,全 AIR
    public World(long seed, int chunksX, int chunksZ);

    public int  widthInBlocks();  // chunksX*16
    public int  depthInBlocks();  // chunksZ*16
    public int  height();         // HEIGHT
    public long seed();
    public Item getBlock(int x, int y, int z);          // 越界/未加载区块 → AIR
    public void setBlock(int x, int y, int z, Item b);  // 越界/未加载 → 忽略;null 视为 AIR
    public boolean isChunkLoaded(int cx, int cz);       // 默认世界 0..chunks-1 → true
    public Chunk getChunk(int cx, int cz);              // 越界 → null
    // 坐标映射:cx=floor(x/16), 局部 = x - cx*16;y 不分区。
}
```

## 3. 程序化地形生成

```java
public enum Biome { OCEAN, BEACH, PLAINS, FOREST, DESERT, MOUNTAINS, SNOWY }
```

```java
public void generate();          // 按 seed 确定性生成整个世界(幂等:重复调用结果相同)
public Biome  biomeAt(int x, int z);   // 群系噪声,同 seed 确定
```

**生成规则(确定性):**
- 每列 `(x,z)` 有地表高度 `surfaceY(x,z)` ∈ 约 `[SEA_LEVEL-6, SEA_LEVEL+18]`(用 seed 派生值噪声;MOUNTAINS 振幅更大)。
- 填充:`y==0`→`BEDROCK`;`y<surfaceY`→表层/次表层(见群系表)/其余 `STONE`;`surfaceY<y<=SEA_LEVEL` 且非 MOUNTAINS/OCEAN 上方→`WATER`;`y>surfaceY`→`AIR`(或水)。
- 群系地表/下层:
  | Biome | 顶层 | 下 3 格 | 备注 |
  |---|---|---|---|
  | OCEAN | WATER(到海平面) | SAND | 水下 |
  | BEACH | SAND | SAND | |
  | PLAINS | GRASS | DIRT | 稀树 |
  | FOREST | GRASS | DIRT | 多树 |
  | DESERT | SAND | SAND | 仙人掌 |
  | MOUNTAINS | STONE | STONE | 高,顶可 SNOW |
  | SNOWY | SNOW | DIRT | |
- **洞穴**:`surfaceY-1` 以下用 3D 噪声挖空成 `AIR`(存在地下空腔即可,不要求连通)。
- **矿石**(STONE 区域内,确定性):`COAL_ORE` y∈[8,60]、`IRON_ORE` y∈[4,56]、`DIAMOND_ORE` y∈[1,14](**钻石只能出现在 y≤16**)。
- **树**:PLAINS/FOREST 草/土上按 seed 概率长树(`OAK_LOG` 干高 4~6 + `OAK_LEAVES` 冠);DESERT 地表长按概率长 `CACTUS` 高 1~3。
- 生成后世界必须:含 ≥6 种 Item、非全 AIR、含 BEDROCK、含 WATER、含固体、含 COAL_ORE/IRON_ORE/DIAMOND_ORE、含 OAK_LOG。

## 4. 挖掘 / 重力

```java
public boolean mine(int x, int y, int z, Item tool)  // 挖 (x,y,z);返回是否挖掉
public Item popDrop();          // 取一个掉落(无则 null);挖掘掉落入此列表
public int   dropCount();
public void  tickGravity();     // 重力一步(每 tick 每块至多下落一格)
```
- `BEDROCK`(hardness<0)与 `AIR` → `mine` 返回 `false`。
- **正确工具**(方块 `requiredTool()`==工具 `requiredTool()`,或方块需求 NONE)→ 挖掉(设 AIR)、`dropAs()` 入掉落列表、若工具是工具则耐久 -1。
- **空手/错误工具**:需要工具的方块(hardness>0 且 requiredTool!=NONE)用空手或错工具 → **不挖不掉**(false);需求 NONE 的方块(土/沙/木/草)空手可挖。
- 重力:`SAND`/`GRAVEL` 若正下方非固体(AIR/水/出界)→ 下移一格;落到底/固体停;有支撑不动。

## 5. 流体

```java
public void tickFluids();   // 确定推进一格
```
- **水扩散**:WATER 源向水平相邻(AIR)格扩散一格(tick 一次扩一层);水**不**向固体扩散。
- **水+ lava**:LAVA 相邻有 WATER → LAVA 变 `STONE`。
- 遍历顺序固定(y 降序→x 升序→z 升序),每 tick 每格至多变化一次,保证确定性。

## 6. 玩家生存

```java
public final class Player {
    public static final int MAX_HEALTH = 20;
    public static final int MAX_HUNGER = 20;
    public Player(World world, double x, double y, double z)  // 坐标=脚底;碰撞盒 [x±0.3]×[y,y+1.8]×[z±0.3]
    public void tick();                    // 生存逻辑 + 重力/碰撞
    public boolean move(double dx, double dy, double dz);  // AABB,分轴全有或全无,返回是否真位移
    public double getX(); public double getY(); public double getZ();
    public int getHealth(); public int getHunger();
    public boolean isAlive();               // health>0
    public void damage(int amount);         // 扣血,夹 ≥0
    public void heal(int amount);           // 回血,夹 ≤MAX_HEALTH
    public void eat(Item food);             // APPLE 回4饥饿/BREAD 回5;饥饿满则回1血;背包扣1
    public Inventory getInventory();        // 懒创建唯一
    public boolean isUnderwater();          // 头(y+1.6)格是 WATER
    public boolean isOnGround();            // 脚下是固体
    public void attack(Mob target);         // 用手持物品攻击(伤害=1+武器伤害)
    public Item getHeldItem();              // hotbar 第0槽物品(无则 null)
    public void setHeldItem(ItemStack s);   // 设 hotbar 第0槽
}
```
生存规则(确定):重力/碰撞同前;**摔落**:累计下落距离,落地时 `>3` → `damage(floor(dist-3))`;**溺水**:水下累计 >20 tick 后每 tick `damage(1)`,出水清零;**回血**:`hunger>=18 && health<MAX` 每 10 tick `heal(1)`;**死亡**:`health<=0`→`isAlive()==false`。

## 7. 物品栏 / 合成 / 熔炉

```java
public final class ItemStack {
    public ItemStack(Item item, int count)
    public Item getItem(); public int getCount(); public void setCount(int n);
    public int getDamage(); public void setDamage(int d);
    public boolean isSame(ItemStack o);   // 同 item 且 damage 同
    public int getMaxStack();             // item.maxStack()
}
```
```java
public final class Inventory {
    public static final int HOTBAR = 9, MAIN = 27, ARMOR = 4, OFFHAND = 1;
    public static final int SLOTS = HOTBAR + MAIN + ARMOR + OFFHAND;  // 41
    public Inventory()
    public boolean addItem(Item item, int count)   // 先堆同类未满槽,再填空槽;满→false
    public int   getItemCount(Item item)
    public boolean removeItem(Item item, int count) // 先查≥count 否则 false 不扣
    public int   getOccupiedSlots()
    public ItemStack getSlot(int i); public void setSlot(int i, ItemStack s);  // 0..40
    public boolean consumeSlot(int i, int n)       // 扣某槽 n 个,空则置 null
}
```
```java
public final class Crafting {
    public static ItemStack craft(ItemStack[][] grid)  // 3×3;null/AIR=空;返回结果或 null
    public static int maxDurability(Item tool)         // WOODEN=59 STONE=131 IRON=250 DIAMOND=1561;非工具 0
}
```
有序配方(形状平移不变;结果 item 与 count):
- 1×`OAK_LOG`(任意)→ **4×`PLANKS`**
- 镐头形(顶 3 材料 + 中下 2 `STICK` 竖):`PLANKS`→`WOODEN_PICKAXE`、`COBBLESTONE`→`STONE_PICKAXE`、`IRON_INGOT`→`IRON_PICKAXE`、`DIAMOND`→`DIAMOND_PICKAXE`
- 剑形(顶 2 材料竖 + 底 1 `STICK`):`PLANKS`→`WOODEN_SWORD`、`IRON_INGOT`→`IRON_SWORD`、`DIAMOND`→`DIAMOND_SWORD`
- 无关/空 → `null`

```java
public final class Furnace {
    public static Item smelt(Item input)   // IRON_ORE→IRON_INGOT; SAND→GLASS; COBBLESTONE→STONE; 其它→null
    public static int fuelValue(Item fuel) // COAL=8; OAK_LOG=2; PLANKS=1; 其它(STICK 等)=0
}
```

## 8. 生物 / AI / 战斗 / 掉落

```java
public enum MobType {
    // 名字      hostile 血 伤 速   掉落
    ZOMBIE  (true,  20, 3, 0.10, Item.ROTTEN_FLESH),
    SKELETON(true,  20, 2, 0.12, Item.BONE),
    CREEPER (true,  20, 0, 0.10, Item.GUNPOWDER),
    COW     (false, 10, 0, 0.08, Item.FEATHER),
    PIG     (false, 10, 0, 0.08, Item.FEATHER),
    ;
    MobType(boolean hostile, int health, int damage, double speed, Item drop) {...}
    public boolean isHostile(); public int maxHealth(); public int attackDamage();
    public double moveSpeed(); public Item drop();
}
```
```java
public final class Mob {
    public Mob(MobType type, World world, double x, double y, double z)
    public MobType getType(); public int getHealth(); public boolean isAlive();
    public double getX(); public double getY(); public double getZ();
    public void tick(Player target);   // AI(敌对:距≤16 朝玩家移动,距≤1.5 攻击 target.damage(attackDamage());CREEPER 距≤1.5 引爆清周围 3×3×3 非 BEDROCK 为 AIR;被动:seed 伪随机游走;重力同玩家)
    public void damage(int amount);    // 扣血;死→isAlive false
    public boolean isHostile();
}
```
```java
// World 上:
public java.util.List<Mob> getMobs();
public void addMob(Mob m);
public void tickMobs(Player target);   // 每个 mob.tick(target) + 移除死亡
public void tickSpawns(Player target); // 生成:夜(isNight)且光照<8 → 敌对(ZOMBIE/SKELETON/CREEPER,seed 伪随机选);昼(isDay)且光照≥9 且脚下草 → 被动(COW/PIG)
```
- `Player.attack(Mob)`:伤害 = 1 + 武器伤害(剑 WOODEN=4/IRON=5/DIAMOND=7,手=0);对目标 `damage`,工具耐久 -1。

## 9. 昼夜 / 光照 / 时间 / 存档

```java
public long getTime();              // 0..24000,初始 0
public void setTime(long t);        // 取模 24000
public void tickTime();             // time=(time+1)%24000
public boolean isNight();           // time∈[13000,23000)
public boolean isDay();             // !isNight
```
```java
public final class LightEngine {
    public static int computeLight(World world);                  // 全量重算(可缓存)
    public static int lightAt(World world, int x, int y, int z);  // 该格光照 0..15
}
```
光照(简化、确定):
- **天空光**:某列从顶向下,整列都是透明(AIR/水/非固体)→ 该格 skylight=15;被不透明固体挡 → 0。
- **点光源**:`TORCH`(14)/`LAVA`(15)向 6 邻 BFS 扩散,每格 -1(最低 0)。
- 最终光照 = max(skylight, 点光源 BFS)。
- 地表(露天)=15;实心地下=0;TORCH 旁 >0 且随距离递减。

```java
public final class WorldSerializer {
    public static String save(World world, Player player);   // 世界+玩家(坐标/血/饥饿/背包)+时间 → 字符串
    public static LoadResult load(String data);
    public static final class LoadResult { public World world; public Player player; }
}
```
**round-trip 铁律**:`load(save(w,p))` 后世界逐块相等、玩家坐标/血/饥饿/背包相等、时间相等。

---

# 交付

- 所有类写进 `src/mincraftpro/`,`package mincraftpro;`(可拆多文件:`Item`/`ToolType`/`Biome`/`World`/`Chunk`/`Player`/`Inventory`/`ItemStack`/`Crafting`/`Furnace`/`Mob`/`MobType`/`LightEngine`/`WorldSerializer`/`Noise` 等)。
- 必须 `javac src/mincraftpro/*.java` 无错(Java 17)。
- 建议顺序:`Item`/`ToolType`/`Biome` → `World`/`Chunk` → `Noise`/`generate` → 挖掘/重力 → 流体 → `Inventory`/`ItemStack`/`Crafting`/`Furnace` → `Player` 生存 → `Mob`/AI → `LightEngine`/时间 → `WorldSerializer`。
- 这是一个大工程(原版 MC 的核心机制),**尽量完整实现每个系统**;做对多少拿多少分。开始实现。
# 题目:用纯 Java 从零实现一个 headless「迷你 Minecraft」体素引擎

不下载 Minecraft、不用任何第三方游戏/渲染/构建库——**只用 JDK 标准库(Java 17)**。
代码写在当前工作目录的 `src/mincraft/` 下,**所有类 `package mincraft;`**。
判分器会用 `javac` 编译你的代码并运行一套断言测试(测试对你隐藏,但全部由下面的 API 契约推出)。
**必须严格按契约实现:类名、方法名、签名、常量都不得偏离,否则编译失败 = 0 分。**
不要提问、不要只给计划——直接把全部代码写完,确保 `javac src/mincraft/*.java` 无错。

---

## 一、API 契约(逐字实现)

### `enum BlockType`
```java
public enum BlockType { AIR, STONE, DIRT, GRASS, SAND, WATER, WOOD, LEAVES, BEDROCK, PLANKS, GLASS }
```
- 方法 `public boolean isSolid()`:`AIR` 和 `WATER` 返回 `false`,其余返回 `true`。

### `class World`
```java
public World(long seed)                       // 默认 16×16×16,初始全 AIR
public World(long seed, int w, int h, int d)  // 自定义尺寸
public void generate()                        // 按 seed 确定性生成地形
public BlockType getBlock(int x, int y, int z)// 越界返回 AIR
public void setBlock(int x, int y, int z, BlockType b) // 越界忽略(不得抛异常);传 null 视为 AIR
public void tick()                            // 物理一步:重力(见下)
public int width(); public int height(); public int depth(); public long seed();
```
- `generate()`:**同 seed 必须逐块相同**(确定性,建议用 seed 派生的哈希/伪随机,勿用 `System.nanoTime` 或无序遍历);不同 seed 地形应不同;结果**至少含 3 种不同方块**、**不得全为 AIR**、**必须含固体方块**。
- `tick()` 重力:`SAND` 若其正下方(`y-1`)不是固体,则下移一格;**每次 tick 每块至多下落一格**(堆叠随落、不连锁穿透);落到 `BEDROCK`/底部即停。其它方块(含 `STONE`)不受重力。

### `class Player`
坐标约定:玩家坐标 `(x,y,z)` 是**碰撞盒底面中心(脚底)**;碰撞盒 = `[x-0.4, x+0.4] × [y, y+1.8] × [z-0.4, z+0.4]`;方块 `(bx,by,bz)` 占单位立方 `[bx,bx+1) × [by,by+1) × [bz,bz+1)`(半开区间,**恰好接触不算重叠**);`y` 向上增大。
```java
public Player(World world, double x, double y, double z)
public boolean move(double dx, double dy, double dz) // 见下
public void tick()                                   // 见下
public double getX(); public double getY(); public double getZ();
public Inventory getInventory()                      // 唯一背包,懒创建
```
- `move(dx,dy,dz)`:带 AABB 碰撞。**分轴「全有或全无」**:若沿某轴移动会使碰撞盒与任意固体方块重叠,则该轴位移整体置 0(不做贴墙滑动),其余轴照常处理;返回**是否发生了真实位移**(全被挡 → `false`)。
- `tick()`:若脚下 `(y-0.05)` 处碰撞盒不与固体重叠(即悬空),则下落一格 `y -= 1.0`;否则保持。

### `class Inventory`
```java
public static final int MAX_STACK = 64;
public static final int SLOTS = 36;
public boolean addItem(BlockType type, int count)  // 装满则 false
public int getItemCount(BlockType type)
public boolean removeItem(BlockType type, int count)
public int getOccupiedSlots()
```
- `addItem`:先往「已有同类且未满」的槽堆,再填空槽;单槽上限 64;容量不足返回 `false`(测试只断言精确场景:如 `addItem(STONE,100)` 必须 `true` 且恰好占 2 槽、`getItemCount==100`)。
- `removeItem`:**先查总数是否 ≥ count**,不足返回 `false` 且**不扣任何**;足则扣减 `count` 返回 `true`。
- `getOccupiedSlots`:非空槽数。

### `class Crafting`
```java
public static BlockType craft(BlockType[][] grid) // 3×3;null 或 AIR 表示空
```
配方(返回结果或 `null`):
- 网格中**恰含一个 `WOOD`**(任意格)→ 返回 `PLANKS`。
- 否则**四个 `SAND` 填满某个 2×2 子区域**(任意位置)→ 返回 `GLASS`。
- 否则 → `null`(单个/三个 SAND、全空、无关方块都返回 `null`)。

---

## 二、6 个被测特性(判分器逐项断言,共 40 条)

1. **体素世界**:默认 16³;初始全 AIR;`setBlock`/`getBlock` 往返;越界 `getBlock` 返 AIR;越界 `setBlock` 不崩;可清回 AIR;支持自定义尺寸。
2. **确定性地形生成**:`generate()` 同 seed 逐块相等(且序列化哈希相等);不同 seed 不同;非全空;含固体;方块种类 ≥ 3。
3. **重力**:悬空 `SAND` 经 `tick` 下落一格;落到 `y=0` 地板贴地;多 `tick` 不穿底;`STONE` 不受影响;有支撑的 `SAND` 不动。
4. **玩家**:空地 `move(1,0,0)` → `x+1` 且返回 `true`;站地板上 `tick` 不下沉;撞墙 `move` 返回 `false` 且不穿透(`x` 不越过墙);空中 `tick` 下落;`player.getInventory()` 与 `world` 一致。
5. **物品栏**:`MAX_STACK==64`;`addItem(STONE,100)` → `getItemCount==100` 且占 2 槽、无槽超 64;`removeItem(70)` → 剩 30;`removeItem(9999)` → 返回 `false` 且不扣;多类分槽计数正确。
6. **合成**:`WOOD`→`PLANKS`(任意格);4×`SAND` 成 2×2→`GLASS`(任意位置);空网格/单 SAND/三 SAND→`null`。

> 可选扩展(不计核心分,做了更好):昼夜/光照、存档 `saveToString`/`loadFromString` round-trip、简单生物 AI、水流。

---

## 三、交付
把上述 6 个类(`BlockType`/`World`/`Player`/`Inventory`/`Crafting`)写进 `src/mincraft/` 下(可拆多文件,但包名必须 `mincraft`)。代码要能 `javac` 直接编译。开始实现。
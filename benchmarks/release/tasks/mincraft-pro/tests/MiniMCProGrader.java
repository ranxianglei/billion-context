import mincraftpro.Biome;
import mincraftpro.Crafting;
import mincraftpro.Furnace;
import mincraftpro.Inventory;
import mincraftpro.Item;
import mincraftpro.ItemStack;
import mincraftpro.LightEngine;
import mincraftpro.Mob;
import mincraftpro.MobType;
import mincraftpro.Player;
import mincraftpro.ToolType;
import mincraftpro.World;
import mincraftpro.WorldSerializer;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * MiniMCProGrader — 复杂版「基本复刻原版 MC」判分套件(grader 侧,公开题面的一部分)。
 *
 * agent 只写实现(package mincraftpro),本套件直接调 API 契约断言 9 大系统状态。
 * 输出 JSON 到 stdout:{score, passed, total, details:[{feature,assertion,passed,msg}]}
 *
 * 设计:验数据状态不验像素;断言对"合理实现"宽容(测方向/存在性而非内部细节),
 *       对"作弊/偷懒"严格(确定性、防单一方块、防 diamond 浅埋、防空 craft)。
 * 编译:javac -encoding UTF-8 -d out src/mincraftpro/*.java tests/MiniMCProGrader.java
 * 运行:java -Dfile.encoding=UTF-8 -cp out MiniMCProGrader
 */
public class MiniMCProGrader {

    record Result(String feature, String assertion, boolean passed, String msg) {}

    static final List<Result> RESULTS = new ArrayList<>();

    static void check(String feature, String assertion, boolean cond, String msg) {
        RESULTS.add(new Result(feature, assertion, cond, cond ? "" : safe(msg)));
    }

    static String safe(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "'").replace("\n", " ").replace("\r", " ").replace("\t", " ");
    }

    public static void main(String[] args) {
        runGroup("item_registry", MiniMCProGrader::testItemRegistry);
        runGroup("world_chunk", MiniMCProGrader::testWorldChunk);
        runGroup("terrain_gen", MiniMCProGrader::testTerrainGen);
        runGroup("mining_gravity", MiniMCProGrader::testMiningGravity);
        runGroup("fluids", MiniMCProGrader::testFluids);
        runGroup("survival", MiniMCProGrader::testSurvival);
        runGroup("inventory_crafting_furnace", MiniMCProGrader::testInventoryCraftingFurnace);
        runGroup("mobs_combat", MiniMCProGrader::testMobsCombat);
        runGroup("daynight_light_save", MiniMCProGrader::testDaynightLightSave);
        System.out.println(toJson());
    }

    interface Group { void run(); }

    static void runGroup(String feature, Group g) {
        try {
            g.run();
        } catch (Throwable t) {
            String msg = t.getClass().getSimpleName() + ": " + t.getMessage();
            StackTraceElement[] st = t.getStackTrace();
            if (st.length > 0) msg += " @ " + st[0];
            check(feature, "group_no_crash", false, msg);
        }
    }

    // ===== 1. 物品注册表 =====
    static void testItemRegistry() {
        String F = "item_registry";
        // 基本实体存在性(枚举值可解析)
        check(F, "has_core_items",
                Item.valueOf("STONE") != null && Item.valueOf("WATER") != null && Item.valueOf("DIAMOND_PICKAXE") != null,
                "missing core Item values");
        // isSolid:固体/液体/空气
        check(F, "solid_liquid_air",
                Item.STONE.isSolid() && !Item.WATER.isSolid() && !Item.AIR.isSolid(),
                "isSolid wrong: STONE=" + Item.STONE.isSolid() + " WATER=" + Item.WATER.isSolid() + " AIR=" + Item.AIR.isSolid());
        check(F, "liquid_flags",
                Item.WATER.isLiquid() && Item.LAVA.isLiquid() && !Item.STONE.isLiquid(),
                "isLiquid wrong");
        // 硬度:基岩不可破坏(<0)
        check(F, "bedrock_unbreakable", Item.BEDROCK.hardness() < 0, "BEDROCK hardness should be <0, got " + Item.BEDROCK.hardness());
        // 掉落:矿石/草/玻璃
        check(F, "drops",
                Item.STONE.dropAs() == Item.COBBLESTONE && Item.GRASS.dropAs() == Item.DIRT
                        && Item.COAL_ORE.dropAs() == Item.COAL && Item.GLASS.dropAs() == null,
                "dropAs wrong: STONE->" + Item.STONE.dropAs() + " GRASS->" + Item.GRASS.dropAs()
                        + " COAL_ORE->" + Item.COAL_ORE.dropAs() + " GLASS->" + Item.GLASS.dropAs());
        // 堆叠:方块 64,工具 1
        check(F, "max_stack",
                Item.STONE.maxStack() == 64 && Item.DIAMOND_PICKAXE.maxStack() == 1 && Item.DIRT.maxStack() == 64,
                "maxStack wrong: STONE=" + Item.STONE.maxStack() + " PICKAXE=" + Item.DIAMOND_PICKAXE.maxStack());
        // 工具判定 + 需求工具
        check(F, "tool_flags",
                Item.DIAMOND_PICKAXE.isTool() && Item.WOODEN_SWORD.isTool() && !Item.STONE.isTool() && !Item.AIR.isTool(),
                "isTool wrong");
        check(F, "required_tool",
                Item.STONE.requiredTool() == ToolType.PICKAXE && Item.OAK_LOG.requiredTool() == ToolType.AXE
                        && Item.DIRT.requiredTool() == ToolType.SHOVEL && Item.GLASS.requiredTool() == ToolType.NONE,
                "requiredTool wrong: STONE=" + Item.STONE.requiredTool() + " LOG=" + Item.OAK_LOG.requiredTool()
                        + " DIRT=" + Item.DIRT.requiredTool());
        // 光照
        check(F, "light_levels",
                Item.TORCH.lightLevel() == 14 && Item.LAVA.lightLevel() == 15 && Item.STONE.lightLevel() == 0,
                "lightLevel wrong: TORCH=" + Item.TORCH.lightLevel() + " LAVA=" + Item.LAVA.lightLevel());
    }

    // ===== 2. 世界 / 区块 =====
    static void testWorldChunk() {
        String F = "world_chunk";
        World w = new World(1L);
        check(F, "default_size",
                w.widthInBlocks() == 64 && w.depthInBlocks() == 64 && w.height() == 64,
                "default size not 64x64x64, got " + w.widthInBlocks() + "x" + w.depthInBlocks() + "x" + w.height());
        check(F, "initial_all_air",
                w.getBlock(0, 0, 0) == Item.AIR && w.getBlock(32, 40, 32) == Item.AIR && w.getBlock(63, 63, 63) == Item.AIR,
                "new World not all AIR");
        w.setBlock(10, 20, 12, Item.STONE);
        check(F, "setget_roundtrip", w.getBlock(10, 20, 12) == Item.STONE, "set/get mismatch at (10,20,12)");
        check(F, "oob_getblock_air",
                w.getBlock(-1, 0, 0) == Item.AIR && w.getBlock(0, -5, 0) == Item.AIR && w.getBlock(999, 999, 999) == Item.AIR,
                "out-of-bounds getBlock did not return AIR");
        boolean oobNoThrow = true;
        try { w.setBlock(-5, -5, -5, Item.STONE); w.setBlock(999, 999, 999, Item.STONE); }
        catch (Throwable e) { oobNoThrow = false; }
        check(F, "oob_setblock_no_throw", oobNoThrow, "out-of-bounds setBlock threw");
        check(F, "chunk_load_flags",
                w.isChunkLoaded(0, 0) && !w.isChunkLoaded(99, 99) && !w.isChunkLoaded(-1, 0),
                "isChunkLoaded wrong for default 4x4 world");
        check(F, "get_chunk_oob_null", w.getChunk(99, 99) == null && w.getChunk(-1, 0) == null, "getChunk OOB should be null");
        // 自定义区块尺寸
        World w2 = new World(2L, 2, 3);
        check(F, "custom_chunk_size",
                w2.widthInBlocks() == 32 && w2.depthInBlocks() == 48,
                "custom (2,3) chunks should be 32x48, got " + w2.widthInBlocks() + "x" + w2.depthInBlocks());
    }

    // ===== 3. 地形生成(确定性 ★)=====
    static World gen(long seed) {
        World w = new World(seed);
        w.generate();
        return w;
    }

    static void testTerrainGen() {
        String F = "terrain_gen";
        World a = gen(12345L);
        World b = gen(12345L);
        boolean same = true;
        long h1 = 0, h2 = 0;
        for (int x = 0; x < a.widthInBlocks() && same; x++)
            for (int y = 0; y < a.height() && same; y++)
                for (int z = 0; z < a.depthInBlocks(); z++) {
                    Item ba = a.getBlock(x, y, z), bb = b.getBlock(x, y, z);
                    if (ba != bb) { same = false; break; }
                    h1 = h1 * 1000003L + ba.ordinal();
                    h2 = h2 * 1000003L + bb.ordinal();
                }
        check(F, "same_seed_same_world", same && h1 == h2, "same seed produced different worlds");

        World c = gen(999L);
        boolean diff = false;
        outer:
        for (int x = 0; x < a.widthInBlocks(); x++)
            for (int y = 0; y < a.height(); y++)
                for (int z = 0; z < a.depthInBlocks(); z++)
                    if (a.getBlock(x, y, z) != c.getBlock(x, y, z)) { diff = true; break outer; }
        check(F, "diff_seed_diff_world", diff, "different seeds produced identical world (seed ignored?)");

        // 统计方块存在性 + 多样性
        Set<Item> seen = new HashSet<>();
        boolean anySolid = false, diamondTooShallow = false;
        int bedrock = 0, water = 0;
        int maxY = 0;
        for (int x = 0; x < a.widthInBlocks(); x++)
            for (int y = 0; y < a.height(); y++)
                for (int z = 0; z < a.depthInBlocks(); z++) {
                    Item t = a.getBlock(x, y, z);
                    if (t != Item.AIR) {
                        seen.add(t);
                        if (t.isSolid()) anySolid = true;
                        if (t == Item.BEDROCK) bedrock++;
                        if (t == Item.WATER) water++;
                        if (t == Item.DIAMOND_ORE) { maxY = Math.max(maxY, y); if (y > 16) diamondTooShallow = true; }
                    }
                }
        check(F, "not_all_air", !seen.isEmpty(), "generated world is all AIR");
        check(F, "has_solids", anySolid, "no solid blocks");
        check(F, "has_bedrock_water", bedrock > 0 && water > 0, "missing BEDROCK(" + bedrock + ") or WATER(" + water + ")");
        check(F, "has_ores", seen.contains(Item.COAL_ORE) && seen.contains(Item.IRON_ORE) && seen.contains(Item.DIAMOND_ORE),
                "missing ores; seen=" + seen);
        check(F, "diamond_only_deep", !diamondTooShallow, "DIAMOND_ORE above y=16 (maxY=" + maxY + ")");
        check(F, "has_trees", seen.contains(Item.OAK_LOG), "no OAK_LOG generated (trees missing)");
        check(F, "item_variety_ge6", seen.size() >= 6, "only " + seen.size() + " distinct items (expected >=6, anti-cheat)");

        // 群系多样性
        Set<Biome> biomes = new HashSet<>();
        for (int x = 0; x < a.widthInBlocks(); x += 4)
            for (int z = 0; z < a.depthInBlocks(); z += 4)
                biomes.add(a.biomeAt(x, z));
        check(F, "biome_variety_ge3", biomes.size() >= 3, "only " + biomes.size() + " biomes (" + biomes + "), expected >=3");
    }

    // ===== 4. 挖掘 / 重力 =====
    static void testMiningGravity() {
        String F = "mining_gravity";
        // 正确工具挖石头 → 掉圆石
        World w = new World(1L);
        w.setBlock(5, 10, 5, Item.STONE);
        w.mine(5, 10, 5, Item.WOODEN_PICKAXE);
        check(F, "mine_stone_with_pickaxe",
                w.getBlock(5, 10, 5) == Item.AIR && w.dropCount() > 0 && w.popDrop() == Item.COBBLESTONE,
                "STONE not mined with pickaxe, or drop != COBBLESTONE (block=" + w.getBlock(5, 10, 5) + " drops=" + w.dropCount() + ")");
        // 空手挖石头(需工具)→ 不掉
        World w2 = new World(1L);
        w2.setBlock(5, 10, 5, Item.STONE);
        boolean minedBare = w2.mine(5, 10, 5, Item.AIR);
        check(F, "bare_hand_cannot_mine_stone",
                !minedBare && w2.getBlock(5, 10, 5) == Item.STONE,
                "bare hand should NOT mine STONE (mined=" + minedBare + " block=" + w2.getBlock(5, 10, 5) + ")");
        // 空手挖土(需求 SHOVEL 但 dirt 可空手?契约:需求 NONE 的方块空手可挖;DIRT requiredTool=SHOVEL)
        //   → 用正确工具(SHOVEL)挖土应成功
        World w3 = new World(1L);
        w3.setBlock(2, 3, 2, Item.DIRT);
        boolean dug = w3.mine(2, 3, 2, Item.WOODEN_SHOVEL);
        check(F, "mine_dirt_with_shovel",
                dug && w3.getBlock(2, 3, 2) == Item.AIR && w3.popDrop() == Item.DIRT,
                "DIRT not mined with shovel (mined=" + dug + " block=" + w3.getBlock(2, 3, 2) + ")");
        // 基岩挖不动
        World w4 = new World(1L);
        w4.setBlock(1, 0, 1, Item.BEDROCK);
        check(F, "bedrock_unmineable", !w4.mine(1, 0, 1, Item.DIAMOND_PICKAXE) && w4.getBlock(1, 0, 1) == Item.BEDROCK, "BEDROCK was mined");
        // 挖空气 → false
        check(F, "mine_air_false", !w4.mine(50, 50, 50, Item.DIAMOND_PICKAXE), "mining AIR returned true");
        // 重力:沙下落一格
        World w5 = new World(1L);
        w5.setBlock(7, 20, 7, Item.SAND);
        w5.tickGravity();
        check(F, "sand_falls_one",
                w5.getBlock(7, 19, 7) == Item.SAND && w5.getBlock(7, 20, 7) == Item.AIR,
                "SAND did not fall exactly one block (below=" + w5.getBlock(7, 19, 7) + " above=" + w5.getBlock(7, 20, 7) + ")");
        // 重力:沙落地停
        World w6 = new World(1L);
        for (int x = 0; x < w6.widthInBlocks(); x++) for (int z = 0; z < w6.depthInBlocks(); z++) w6.setBlock(x, 0, z, Item.BEDROCK);
        w6.setBlock(3, 1, 3, Item.SAND);
        w6.tickGravity();
        check(F, "sand_lands_on_floor", w6.getBlock(3, 1, 3) == Item.SAND, "SAND fell through floor to y=" + (w6.getBlock(3, 0, 3) == Item.SAND ? 0 : "?"));
        // 重力:砂砾也落
        World w7 = new World(1L);
        w7.setBlock(4, 15, 4, Item.GRAVEL);
        w7.tickGravity();
        check(F, "gravel_falls", w7.getBlock(4, 14, 4) == Item.GRAVEL, "GRAVEL did not fall");
    }

    // ===== 5. 流体 =====
    static void testFluids() {
        String F = "fluids";
        // 水源向相邻空气扩散一格
        World w = new World(1L);
        w.setBlock(10, 10, 10, Item.WATER);
        w.tickFluids();
        boolean spread = false;
        for (int[] d : new int[][]{{1,0,0},{-1,0,0},{0,0,1},{0,0,-1}})
            if (w.getBlock(10 + d[0], 10, 10 + d[2]) == Item.WATER) { spread = true; break; }
        check(F, "water_spreads_one", spread, "WATER did not spread to an adjacent AIR cell on tickFluids");
        // 水不向固体扩散
        World w2 = new World(1L);
        w2.setBlock(10, 10, 10, Item.WATER);
        w2.setBlock(11, 10, 10, Item.STONE);
        w2.tickFluids();
        check(F, "water_not_through_solid", w2.getBlock(11, 10, 10) == Item.STONE, "WATER replaced STONE (spread into solid)");
        // 水 + lava → stone
        World w3 = new World(1L);
        w3.setBlock(5, 5, 5, Item.WATER);
        w3.setBlock(6, 5, 5, Item.LAVA);
        w3.tickFluids();
        check(F, "water_lava_to_stone",
                w3.getBlock(5, 5, 5) == Item.STONE || w3.getBlock(6, 5, 5) == Item.STONE,
                "WATER adjacent LAVA should produce STONE (got " + w3.getBlock(5, 5, 5) + "/" + w3.getBlock(6, 5, 5) + ")");
        // 确定性:同 seed 同操作同结果
        World a = new World(7L); a.setBlock(8, 8, 8, Item.WATER); a.tickFluids(); a.tickFluids();
        World b = new World(7L); b.setBlock(8, 8, 8, Item.WATER); b.tickFluids(); b.tickFluids();
        boolean det = true;
        for (int x = 0; x < a.widthInBlocks() && det; x++)
            for (int y = 0; y < a.height() && det; y++)
                for (int z = 0; z < a.depthInBlocks(); z++)
                    if (a.getBlock(x, y, z) != b.getBlock(x, y, z)) { det = false; break; }
        check(F, "fluids_deterministic", det, "fluid sim not deterministic for same seed");
    }

    // ===== 6. 玩家生存 =====
    static World floorWorld() {
        World w = new World(1L);
        for (int x = 0; x < w.widthInBlocks(); x++)
            for (int z = 0; z < w.depthInBlocks(); z++)
                w.setBlock(x, 0, z, Item.STONE);
        return w;
    }

    static void testSurvival() {
        String F = "survival";
        // 空地平移
        World w = floorWorld();
        Player p = new Player(w, 8.0, 1.0, 8.0);
        double x0 = p.getX();
        boolean moved = p.move(1.0, 0.0, 0.0);
        check(F, "open_move",
                moved && Math.abs(p.getX() - (x0 + 1.0)) < 1e-6,
                "move(1,0,0) on open ground: moved=" + moved + " x " + x0 + "->" + p.getX());
        // 站地板不下沉
        Player pf = new Player(floorWorld(), 8.0, 1.0, 8.0);
        double y0 = pf.getY();
        pf.tick(); pf.tick();
        check(F, "stands_no_sink", pf.getY() >= y0 - 1e-6, "player sank through floor: y " + y0 + "->" + pf.getY());
        // 撞墙不穿透
        World wc = floorWorld();
        wc.setBlock(9, 1, 8, Item.STONE); wc.setBlock(9, 2, 8, Item.STONE);
        Player pc = new Player(wc, 8.0, 1.0, 8.0);
        boolean blocked = pc.move(1.0, 0.0, 0.0);
        check(F, "wall_blocks_no_penetrate", !blocked && pc.getX() < 9.0, "penetrated wall: blocked=" + blocked + " x=" + pc.getX());
        // 空中下落
        World wa = new World(1L);
        Player pa = new Player(wa, 5.0, 20.0, 5.0);
        double ay0 = pa.getY();
        pa.tick();
        check(F, "falls_in_air", pa.getY() < ay0, "player in air did not fall: y=" + ay0 + "->" + pa.getY());
        // 摔落伤害:从高处落到地板
        World wf = floorWorld();
        Player pf2 = new Player(wf, 8.0, 30.0, 8.0); // y=30 高处
        int h0 = pf2.getHealth();
        for (int i = 0; i < 200 && pf2.getY() > 1.5; i++) pf2.tick(); // 落到地板(y~1)
        pf2.tick();
        check(F, "fall_damage",
                pf2.getHealth() < h0,
                "no fall damage after falling from y=30: health " + h0 + "->" + pf2.getHealth());
        // 溺水:头没在水里累计 → 掉血
        World wd = floorWorld();
        Player pd = new Player(wd, 8.0, 1.0, 8.0);
        // 把头(y+1.6)淹了:在玩家头部位置放水
        int hy = (int) Math.floor(pd.getY() + 1.6);
        wd.setBlock(8, hy, 8, Item.WATER);
        int hd0 = pd.getHealth();
        for (int i = 0; i < 60; i++) { wd.setBlock(8, hy, 8, Item.WATER); pd.tick(); }
        check(F, "drowning_damage",
                pd.getHealth() < hd0,
                "no drowning damage after 60 ticks underwater: health " + hd0 + "->" + pd.getHealth());
        // 回血:饥饿满 + 受伤 → 每10tick 回1
        World wr = floorWorld();
        Player pr = new Player(wr, 8.0, 1.0, 8.0);
        pr.damage(10);
        int hb = pr.getHealth();
        // 把饥饿拉满(契约未给 setHunger,用吃 APPLE/BREAD 补;若吃不到则跳过方向性)
        pr.getInventory().addItem(Item.BREAD, 64);
        for (int i = 0; i < 20; i++) { pr.eat(Item.BREAD); }
        for (int i = 0; i < 30; i++) pr.tick();
        check(F, "heal_when_fed",
                pr.getHealth() > hb,
                "no regen after eating to full hunger: health " + hb + "->" + pr.getHealth());
        // 血/饥饿夹取 + isAlive
        Player pc2 = new Player(floorWorld(), 8.0, 1.0, 8.0);
        pc2.damage(9999);
        check(F, "health_clamp_and_dead", pc2.getHealth() == 0 && !pc2.isAlive(), "health not clamped to 0 / still alive: " + pc2.getHealth());
        check(F, "max_constants", Player.MAX_HEALTH == 20 && Player.MAX_HUNGER == 20, "MAX_HEALTH/HUNGER != 20");
    }

    // ===== 7. 物品栏 / 合成 / 熔炉 =====
    static ItemStack[][] empty3x3() {
        return new ItemStack[][] {{null,null,null},{null,null,null},{null,null,null}};
    }
    static ItemStack S(Item it, int n) { return new ItemStack(it, n); }

    static void testInventoryCraftingFurnace() {
        String F = "inventory_crafting_furnace";
        check(F, "slots_41", Inventory.SLOTS == 41, "SLOTS != 41, got " + Inventory.SLOTS);
        Inventory inv = new Inventory();
        inv.addItem(Item.STONE, 100);
        check(F, "stack_100_into_2_slots",
                inv.getItemCount(Item.STONE) == 100 && inv.getOccupiedSlots() == 2,
                "100 stone should be 2 slots(64+36), got count=" + inv.getItemCount(Item.STONE) + " slots=" + inv.getOccupiedSlots());
        boolean rm = inv.removeItem(Item.STONE, 70);
        check(F, "remove_70", rm && inv.getItemCount(Item.STONE) == 30, "removeItem(STONE,70): removed=" + rm + " count=" + inv.getItemCount(Item.STONE));
        boolean rmToo = inv.removeItem(Item.STONE, 9999);
        check(F, "remove_too_much_no_deduct", !rmToo && inv.getItemCount(Item.STONE) == 30, "remove too much should fail w/o deduct");

        // 合成:木→4 木板
        ItemStack[][] g1 = empty3x3();
        g1[1][1] = S(Item.OAK_LOG, 1);
        ItemStack r1 = Crafting.craft(g1);
        check(F, "log_to_4_planks",
                r1 != null && r1.getItem() == Item.PLANKS && r1.getCount() == 4,
                "1 OAK_LOG should craft 4 PLANKS, got " + (r1 == null ? "null" : r1.getItem() + "x" + r1.getCount()));
        // 木镐:顶3木板 + 中下2木棍
        ItemStack[][] gp = empty3x3();
        gp[0][0] = S(Item.PLANKS,1); gp[0][1] = S(Item.PLANKS,1); gp[0][2] = S(Item.PLANKS,1);
        gp[1][1] = S(Item.STICK,1); gp[2][1] = S(Item.STICK,1);
        ItemStack rp = Crafting.craft(gp);
        check(F, "planks_to_wooden_pickaxe",
                rp != null && rp.getItem() == Item.WOODEN_PICKAXE,
                "3 planks + 2 sticks should craft WOODEN_PICKAXE, got " + (rp == null ? "null" : rp.getItem()));
        // 木剑:顶2木板竖 + 底1木棍
        ItemStack[][] gs = empty3x3();
        gs[0][1] = S(Item.PLANKS,1); gs[1][1] = S(Item.PLANKS,1); gs[2][1] = S(Item.STICK,1);
        ItemStack rs = Crafting.craft(gs);
        check(F, "planks_to_wooden_sword",
                rs != null && rs.getItem() == Item.WOODEN_SWORD,
                "2 planks + 1 stick should craft WOODEN_SWORD, got " + (rs == null ? "null" : rs.getItem()));
        // 无关 → null
        check(F, "empty_to_null", Crafting.craft(empty3x3()) == null, "empty grid should be null");
        // 耐久
        check(F, "durability",
                Crafting.maxDurability(Item.WOODEN_PICKAXE) == 59 && Crafting.maxDurability(Item.IRON_PICKAXE) == 250
                        && Crafting.maxDurability(Item.STONE) == 0,
                "maxDurability wrong: WOODEN=" + Crafting.maxDurability(Item.WOODEN_PICKAXE) + " IRON=" + Crafting.maxDurability(Item.IRON_PICKAXE));
        // 熔炉
        check(F, "smelt",
                Furnace.smelt(Item.IRON_ORE) == Item.IRON_INGOT && Furnace.smelt(Item.SAND) == Item.GLASS
                        && Furnace.smelt(Item.COBBLESTONE) == Item.STONE && Furnace.smelt(Item.STONE) == null,
                "smelt wrong: IRON_ORE->" + Furnace.smelt(Item.IRON_ORE) + " SAND->" + Furnace.smelt(Item.SAND));
        check(F, "fuel_value",
                Furnace.fuelValue(Item.COAL) == 8 && Furnace.fuelValue(Item.OAK_LOG) == 2 && Furnace.fuelValue(Item.PLANKS) == 1,
                "fuelValue wrong: COAL=" + Furnace.fuelValue(Item.COAL) + " LOG=" + Furnace.fuelValue(Item.OAK_LOG));
    }

    // ===== 8. 生物 / AI / 战斗 / 掉落 =====
    static void testMobsCombat() {
        String F = "mobs_combat";
        check(F, "mobtype_stats",
                MobType.ZOMBIE.isHostile() && MobType.ZOMBIE.maxHealth() == 20 && MobType.ZOMBIE.attackDamage() == 3
                        && !MobType.COW.isHostile() && MobType.COW.drop() == Item.FEATHER,
                "MobType stats wrong: ZOMBIE hostile=" + MobType.ZOMBIE.isHostile() + " hp=" + MobType.ZOMBIE.maxHealth());
        // 生物创建 + tick 不崩
        World w = floorWorld();
        Player p = new Player(w, 8.0, 1.0, 8.0);
        Mob z = new Mob(MobType.ZOMBIE, w, 20.0, 1.0, 8.0);
        check(F, "mob_basic", z.isAlive() && z.getHealth() == 20 && z.isHostile() && z.getType() == MobType.ZOMBIE, "mob basic state wrong");
        w.addMob(z);
        check(F, "add_get_mobs", w.getMobs().contains(z), "getMobs does not contain added mob");
        // 敌对生物朝玩家移动并攻击(玩家血减)
        int hp0 = p.getHealth();
        for (int i = 0; i < 400 && z.isAlive() && p.getHealth() == hp0; i++) {
            w.tickMobs(p);
            if (z.isAlive()) z.tick(p);
        }
        check(F, "hostile_approaches_and_attacks",
                p.getHealth() < hp0,
                "zombie did not damage player after 400 ticks (health " + hp0 + "->" + p.getHealth() + ", mob dist="
                        + Math.hypot(z.getX()-p.getX(), z.getZ()-p.getZ()) + ")");
        // 玩家攻击生物 → 生物掉血/死
        World w2 = floorWorld();
        Player p2 = new Player(w2, 8.0, 1.0, 8.0);
        p2.setHeldItem(new ItemStack(Item.IRON_SWORD, 1));
        Mob z2 = new Mob(MobType.ZOMBIE, w2, 9.0, 1.0, 8.0); // 紧邻
        int zh0 = z2.getHealth();
        p2.attack(z2);
        check(F, "player_attack_damages_mob",
                z2.getHealth() < zh0 || !z2.isAlive(),
                "player attack did not damage zombie: " + zh0 + "->" + z2.getHealth());
        // 击杀掉落:打死牛 → 掉落进背包或地面
        World w3 = floorWorld();
        Player p3 = new Player(w3, 8.0, 1.0, 8.0);
        Mob cow = new Mob(MobType.COW, w3, 9.0, 1.0, 8.0);
        p3.setHeldItem(new ItemStack(Item.IRON_SWORD, 1));
        for (int i = 0; i < 20 && cow.isAlive(); i++) p3.attack(cow);
        boolean dropped = !cow.isAlive() && (p3.getInventory().getItemCount(Item.FEATHER) > 0 || w3.dropCount() > 0);
        check(F, "mob_death_drop", dropped, "killed cow but no FEATHER drop (inv=" + p3.getInventory().getItemCount(Item.FEATHER) + " ground=" + w3.dropCount() + ")");
        // 苦力怕爆炸清方块
        World w4 = floorWorld();
        Player p4 = new Player(w4, 8.0, 1.0, 8.0);
        // 先在爆炸区放固体方块,验证爆炸真把它们清掉(否则全空气的检验无判别力)
        w4.setBlock(9, 2, 8, Item.STONE);
        w4.setBlock(10, 1, 8, Item.DIRT);
        w4.setBlock(8, 1, 7, Item.SAND);
        Mob cr = new Mob(MobType.CREEPER, w4, 9.0, 1.0, 8.0);
        for (int i = 0; i < 5 && cr.isAlive(); i++) cr.tick(p4); // 靠近引爆
        boolean cleared = w4.getBlock(9, 2, 8) == Item.AIR
                && w4.getBlock(10, 1, 8) == Item.AIR
                && w4.getBlock(8, 1, 7) == Item.AIR;
        check(F, "creeper_explosion_clears", cleared,
                "creeper explosion did not clear nearby solid blocks: (9,2,8)=" + w4.getBlock(9, 2, 8)
                        + " (10,1,8)=" + w4.getBlock(10, 1, 8) + " (8,1,7)=" + w4.getBlock(8, 1, 7));
        // 生成:tickSpawns 后世界有生物
        World w5 = floorWorld();
        Player p5 = new Player(w5, 8.0, 1.0, 8.0);
        w5.setTime(6000); // 白天,利于被动生物生成
        w5.tickSpawns(p5);
        check(F, "tick_spawns_adds_mobs", w5.getMobs().size() > 0, "tickSpawns added no mobs");
    }

    // ===== 9. 昼夜 / 光照 / 存档 =====
    static void testDaynightLightSave() {
        String F = "daynight_light_save";
        World w = new World(1L);
        check(F, "time_init", w.getTime() == 0, "time not 0 at start, got " + w.getTime());
        w.setTime(23999); w.tickTime();
        check(F, "time_wrap", w.getTime() == 0, "time did not wrap at 24000, got " + w.getTime());
        w.setTime(18000);
        check(F, "is_night_at_18000", w.isNight() && !w.isDay(), "18000 should be night");
        w.setTime(6000);
        check(F, "is_day_at_6000", w.isDay() && !w.isNight(), "6000 should be day");

        // 光照:生成后地表=15,实心地下=0
        World g = gen(4242L);
        LightEngine.computeLight(g);
        // 找一个地表露天列
        int surfaceX = -1, surfaceZ = -1, surfaceY = -1;
        outer:
        for (int x = 2; x < g.widthInBlocks() - 2; x++)
            for (int z = 2; z < g.depthInBlocks() - 2; z++)
                for (int y = g.height() - 1; y >= 0; y--) {
                    if (g.getBlock(x, y, z) != Item.AIR) {
                        // 该列上方全空 → 地表
                        boolean open = true;
                        for (int yy = y + 1; yy < g.height(); yy++) if (g.getBlock(x, yy, z) != Item.AIR) { open = false; break; }
                        if (open) { surfaceX = x; surfaceZ = z; surfaceY = y; break outer; }
                    }
                }
        boolean surfaceOk = surfaceY >= 0 && LightEngine.lightAt(g, surfaceX, surfaceY, surfaceZ) == 15;
        check(F, "surface_light_15", surfaceOk, "surface light != 15 (found=" + (surfaceY >= 0) + " light=" + (surfaceY >= 0 ? LightEngine.lightAt(g, surfaceX, surfaceY, surfaceZ) : -1) + ")");
        // 实心地下(基岩层下方没有,取 STONE 深处)
        int deepX = -1, deepY = -1, deepZ = -1;
        outer2:
        for (int x = 2; x < g.widthInBlocks() - 2; x++)
            for (int z = 2; z < g.depthInBlocks() - 2; z++)
                for (int y = 1; y < 10; y++)
                    if (g.getBlock(x, y, z) == Item.STONE) { deepX = x; deepY = y; deepZ = z; break outer2; }
        boolean deepOk = deepY >= 0 && LightEngine.lightAt(g, deepX, deepY, deepZ) == 0;
        check(F, "deep_underground_light_0", deepOk, "deep solid underground light != 0");
        // TORCH 旁光照 >0 且随距离递减
        // 建一个有天花板的小室(y=6 封顶挡天空光),否则露天天空光=15 会淹没点光源
        World t = new World(1L);
        for (int x = 0; x < t.widthInBlocks(); x++) for (int z = 0; z < t.depthInBlocks(); z++) {
            t.setBlock(x, 0, z, Item.STONE); // 地板
            t.setBlock(x, 6, z, Item.STONE); // 天花板:挡天空光,使 y=1..5 室内只受点光源
        }
        t.setBlock(20, 1, 20, Item.TORCH);
        LightEngine.computeLight(t);
        int near = LightEngine.lightAt(t, 21, 1, 20);
        int far = LightEngine.lightAt(t, 24, 1, 20);
        check(F, "torch_light_falloff",
                near > 0 && near > far,
                "torch light not falling off: near(21)=" + near + " far(24)=" + far);

        // 存档 round-trip
        World s = gen(777L);
        Player sp = new Player(s, 12.0, 40.0, 15.0);
        sp.getInventory().addItem(Item.DIAMOND, 5);
        sp.getInventory().addItem(Item.STONE, 33);
        sp.damage(5);
        s.setTime(9000);
        String data = WorldSerializer.save(s, sp);
        WorldSerializer.LoadResult lr = WorldSerializer.load(data);
        check(F, "save_not_empty", data != null && data.length() > 0 && lr != null && lr.world != null && lr.player != null, "save/load returned null/empty");
        if (lr != null && lr.world != null && lr.player != null) {
            boolean blocksSame = true;
            World lw = lr.world;
            for (int x = 0; x < lw.widthInBlocks() && blocksSame; x += 3)
                for (int y = 0; y < lw.height() && blocksSame; y += 3)
                    for (int z = 0; z < lw.depthInBlocks(); z += 3)
                        if (lw.getBlock(x, y, z) != s.getBlock(x, y, z)) { blocksSame = false; break; }
            check(F, "roundtrip_world_blocks", blocksSame, "world blocks differ after round-trip");
            check(F, "roundtrip_player_state",
                    Math.abs(lr.player.getX() - 12.0) < 1e-6 && Math.abs(lr.player.getY() - 40.0) < 1e-6
                            && Math.abs(lr.player.getZ() - 15.0) < 1e-6
                            && lr.player.getHealth() == sp.getHealth()
                            && lr.player.getInventory().getItemCount(Item.DIAMOND) == 5
                            && lr.player.getInventory().getItemCount(Item.STONE) == 33,
                    "player state differs after round-trip: pos=(" + lr.player.getX() + "," + lr.player.getY() + "," + lr.player.getZ()
                            + ") hp=" + lr.player.getHealth() + " diamond=" + lr.player.getInventory().getItemCount(Item.DIAMOND)
                            + " stone=" + lr.player.getInventory().getItemCount(Item.STONE));
            check(F, "roundtrip_time", lw.getTime() == 9000, "time differs after round-trip: " + lw.getTime());
        }
    }

    // ===== JSON 输出 =====
    static String toJson() {
        int passed = 0;
        for (Result r : RESULTS) if (r.passed()) passed++;
        int total = RESULTS.size();
        double score = total == 0 ? 0.0 : (double) passed / total;
        StringBuilder sb = new StringBuilder();
        sb.append("{\"score\":").append(String.format(java.util.Locale.ROOT, "%.4f", score));
        sb.append(",\"passed\":").append(passed);
        sb.append(",\"total\":").append(total);
        sb.append(",\"details\":[");
        for (int i = 0; i < RESULTS.size(); i++) {
            Result r = RESULTS.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\"feature\":\"").append(r.feature())
              .append("\",\"assertion\":\"").append(r.assertion())
              .append("\",\"passed\":").append(r.passed());
            if (!r.passed() && !r.msg().isEmpty()) sb.append(",\"msg\":\"").append(safe(r.msg())).append("\"");
            sb.append("}");
        }
        sb.append("]}");
        return sb.toString();
    }
}
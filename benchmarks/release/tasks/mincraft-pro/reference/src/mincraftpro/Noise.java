package mincraftpro;

/** 确定性噪声/哈希工具(纯函数,同输入同输出;禁 random/nanoTime)。 */
public final class Noise {
    private Noise() {}

    /** splitmix64 风格整数哈希(雪崩好,确定性)。 */
    public static long hash(long seed, long x, long z) {
        long h = seed;
        h ^= x + 0x9E3779B97F4A7C15L;
        h = (h ^ (h >>> 30)) * 0xBF58476D1CE4E5B9L;
        h ^= z + 0x94D049BB133111EBL;
        h = (h ^ (h >>> 27)) * 0x94D049BB133111EBL;
        h ^= h >>> 31;
        return h;
    }

    /** 3D 哈希(洞穴用)。 */
    public static long hash3(long seed, long x, long y, long z) {
        long h = seed;
        h ^= x * 0x27D4EB2F165667C5L;
        h = Long.rotateLeft(h, 23) + (h >>> 3);
        h ^= y * 0x165667B19E3779F9L;
        h = Long.rotateLeft(h, 25) + (h >>> 3);
        h ^= z * 0x27D4EB2F165667C5L;
        h = (h ^ (h >>> 16)) * 0x2545F4914F6CDD1DL;
        h ^= h >>> 16;
        return h;
    }

    /** 归一化到 [0,1) 的确定性伪随机(按坐标+seed)。 */
    public static double unit(long seed, long x, long z) {
        long h = hash(seed, x, z);
        return (h >>> 11) * (1.0 / 9007199254740992.0); // 53 bit
    }

    /** 范围 [lo,hi] 整数(含)。 */
    public static int range(long seed, long x, long z, int lo, int hi) {
        if (hi <= lo) return lo;
        long h = hash(seed, x, z);
        return lo + (int) ((h >>> 1) % (hi - lo + 1));
    }

    /** 值噪声(双线性插值,确定性),用于平滑地形。scale 为晶格间距。 */
    public static double valueNoise(long seed, double x, double z, double scale) {
        double sx = x / scale, sz = z / scale;
        int x0 = floorInt(sx), z0 = floorInt(sz);
        double fx = sx - x0, fz = sz - z0;
        double ux = fx * fx * (3 - 2 * fx);
        double uz = fz * fz * (3 - 2 * fz);
        double v00 = unit(seed, x0, z0);
        double v10 = unit(seed, x0 + 1, z0);
        double v01 = unit(seed, x0, z0 + 1);
        double v11 = unit(seed, x0 + 1, z0 + 1);
        double a = v00 + (v10 - v00) * ux;
        double b = v01 + (v11 - v01) * ux;
        return a + (b - a) * uz;
    }

    private static int floorInt(double v) { return (int) Math.floor(v); }
}
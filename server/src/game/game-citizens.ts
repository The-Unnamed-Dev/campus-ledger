import { createHash } from 'node:crypto';
import type { GameCitizen } from '../generated/prisma/client.js';
import type { BuildingFamily } from './game-rules.js';

type Score = 1 | 2 | 3 | 4 | 5;
type Abilities = Record<'cooking' | 'knowledge' | 'sports' | 'social' | 'handiwork', Score>;

function template(key: string, name: string, personality: string,
  [cooking, knowledge, sports, social, handiwork]: [Score, Score, Score, Score, Score],
  favoriteFamily: BuildingFamily, ...lines: string[]) {
  return { key, name, personality, abilities: { cooking, knowledge, sports, social, handiwork } satisfies Abilities,
    favoriteFamily, lines };
}

// 模板 key 已用于存档，后续更新保留已发布的 key 和能力值。
export const CITIZEN_TEMPLATES = [
  template('lin-xiaoman', '林小满', '喜欢试新配方，做事有条理。', [5, 3, 2, 4, 3], 'canteen', '今天的汤我多煮了一份。', '配方记下来了，下次还能做。'),
  template('chen-yu', '陈予', '安静细致，遇到问题喜欢做笔记。', [2, 5, 2, 3, 4], 'library', '靠窗那排书架最适合慢慢逛。', '我把借阅清单整理好了。'),
  template('zhou-ziran', '周子然', '行动快，空闲时总想出门骑一圈。', [2, 3, 5, 3, 4], 'bike_shed', '骑车绕校园一圈刚好能醒醒神。', '出发前我会看看车胎。'),
  template('xu-qinghe', '许晴禾', '擅长记住面孔，也记得大家爱买什么。', [3, 3, 2, 5, 2], 'store', '热豆浆到了，给你留一杯？', '下雨天的伞摆到门口比较好找。'),
  template('tang-you', '唐柚', '打球认真，比分落后也稳得住。', [3, 2, 5, 4, 2], 'court', '投完这组球再休息。', '这次换你选队友。'),
  template('liu-he', '刘禾', '擅长收纳，能修好宿舍里的小毛病。', [3, 2, 3, 3, 5], 'dorm', '松掉的柜门已经调好了。', '钥匙放门边，出门就想得起来。'),
  template('shen-yue', '沈月', '手稳心细，说话温和。', [3, 4, 2, 3, 5], 'clinic', '出门运动记得带水。', '需要创可贴的话，就在左边的抽屉。'),
  template('qiao-xing', '乔星', '喜欢算明细，遇到复杂数字也有耐心。', [2, 5, 3, 3, 3], 'bank', '我再核对一遍这笔找零。', '攒下一点，月底就轻松一点。'),
  template('guo-cheng', '郭橙', '喜欢把杂事列成清单，借出去的东西也记得归还。', [2, 5, 2, 4, 3], 'work_center', '值班表我排好了，你看看时间。', '今天最后一项也勾掉了。'),
  template('song-zhi', '宋栀', '开朗热心，能一眼找到货架上的包裹。', [3, 2, 3, 5, 4], 'post', '大件在下面一层，搬不动就喊我。', '小心，那个包裹上的贴纸写了易碎。'),
  template('su-ming', '苏鸣', '喜欢张罗活动，也会耐心听大家的点子。', [2, 3, 3, 5, 4], 'club', '想来看看我们的招新板吗？', '海报还差一张，正好留给新点子。'),
  template('yan-qiao', '严桥', '喜欢研究火候，忙起来也会留意身边的人。', [5, 3, 3, 2, 4], 'canteen', '这锅要再等两分钟，香味才出来。', '想少一点辣，跟我说就行。'),
  template('lu-jia', '陆佳', '爱读旧杂志，擅长从一堆材料里理出头绪。', [2, 5, 3, 2, 3], 'library', '你找的是上个月那一期吗？', '我给这套旧书补了索引。'),
  template('e-ning', '鄂宁', '肯花时间检查装备，对细小磨损很敏感。', [2, 3, 4, 2, 5], 'bike_shed', '车篮的螺丝今天刚换。', '别急，我先把链条装回去。'),
  template('peng-xiaoyu', '彭小雨', '嘴甜记性好，喜欢整理新到的零食。', [4, 2, 3, 5, 2], 'store', '这包饼干是今天刚到的。', '箱子里还有两瓶橘子汽水。'),
  template('jiang-zhou', '江舟', '爱运动，会主动带初学的同学热身。', [2, 3, 5, 4, 3], 'court', '先活动手腕，再练投篮。', '你这球接得很稳。'),
  template('wu-wen', '吴闻', '擅长缝补，桌上常放着一卷备用线。', [4, 2, 2, 3, 5], 'dorm', '书包肩带我缝了两道，会牢一些。', '晒好的被子可以收回来了。'),
  template('tao-ran', '陶然', '观察仔细，习惯先问清楚再动手。', [2, 4, 3, 3, 5], 'clinic', '先坐会儿，我给你倒杯温水。', '说慢一点也没关系，我听着。'),
  template('he-nan', '何楠', '核算认真，喜欢把复杂步骤讲得简单。', [3, 5, 2, 4, 2], 'bank', '我把这几笔放到一页，比较好核对。', '算清楚就好，慢一点没关系。'),
  template('lu-xiao', '卢晓', '靠谱守时，乐于帮别人对调值班时间。', [2, 5, 3, 4, 4], 'work_center', '换班的消息我已经记进表里。', '早到一点，可以先把桌面收拾好。'),
  template('li-qiao', '黎巧', '喜欢包装礼物，剪纸和打结都很熟练。', [3, 2, 2, 4, 5], 'post', '你想要蓝丝带还是绿色的？', '这盒要多垫一层纸，角才不容易压坏。'),
  template('wei-lan', '魏蓝', '擅长破冰，能把临时拼成的小队带热闹。', [3, 3, 4, 5, 2], 'club', '来得正好，我们刚缺一位。', '慢慢想，大家的意见都可以贴上来。'),
  template('zhao-xia', '赵夏', '喜欢做点心，也能把台面收拾得干干净净。', [5, 2, 3, 3, 4], 'canteen', '刚烤好的那盘先凉一凉。', '这一份我做成了不太甜的。'),
  template('mao-ye', '毛野', '好奇心强，看到陌生术语就要查一查。', [3, 5, 4, 2, 2], 'library', '书里的那张地图让我看了好久。', '我找到了一本更短的入门读物。'),
  template('xie-cheng', '谢程', '爱跑腿，熟悉校园里的近道和坡道。', [2, 3, 5, 3, 3], 'bike_shed', '东侧的小坡可以骑慢一点。', '从广场过去少等一个路口。'),
  template('fan-xi', '范夕', '肯听人说话，交接时会把琐事讲得清楚。', [4, 3, 2, 5, 3], 'store', '新价签在收银台右手边。', '晚一点的同学也能买到面包。'),
  template('meng-yuan', '孟远', '球场上敢拼，照顾队友时又很细心。', [2, 2, 5, 3, 4], 'court', '水在场边，下场记得喝两口。', '你往左跑，我给你掩护。'),
  template('cai-yuan', '蔡圆', '爱照顾公共空间，见到损坏会顺手记下来。', [3, 3, 2, 4, 5], 'dorm', '走廊的灯换好了，晚上亮一些。', '这把椅子我放到窗边晒晒。'),
  template('ning-zhi', '宁知', '做事稳当，喜欢把常用工具摆在固定位置。', [2, 4, 2, 4, 5], 'clinic', '消毒用品在第二层，够用。', '新的冰袋冻好了，随时能拿。'),
  template('gao-chen', '高晨', '爱琢磨省时的办法，也乐意替别人解答问题。', [2, 5, 3, 4, 3], 'work_center', '这张表可以一次核对完。', '有空我们把值班说明再简化一下。'),
] as const;

const templatesByKey = new Map(CITIZEN_TEMPLATES.map((item) => [item.key, item]));
const primaryAbility: Record<BuildingFamily, keyof Abilities> = {
  canteen: 'cooking', library: 'knowledge', work_center: 'knowledge', bank: 'knowledge',
  court: 'sports', bike_shed: 'sports', store: 'social', post: 'social', club: 'social',
  clinic: 'handiwork', dorm: 'handiwork',
};

function profileFor(key: string) {
  const profile = templatesByKey.get(key);
  if (!profile) throw new Error('GAME_CITIZEN_TEMPLATE_MISSING');
  return profile;
}

export function pickVisitors(userId: string, day: string, streakDays: number, residents: ReadonlySet<string>) {
  const count = Math.min(3, 1 + Math.floor(streakDays / 3));
  return CITIZEN_TEMPLATES.filter(({ key }) => !residents.has(key)).map(({ key }) => ({
    key, rank: createHash('sha256').update(JSON.stringify([userId, day, key])).digest(),
  })).sort((a, b) => Buffer.compare(a.rank, b.rank)).slice(0, count).map(({ key }) => key);
}

export function matchScore(templateKey: string, family: string): Score {
  if (!Object.hasOwn(primaryAbility, family)) throw new Error('GAME_BUILDING_FAMILY_INVALID');
  return profileFor(templateKey).abilities[primaryAbility[family as BuildingFamily]];
}

export function presentCitizen(citizen: GameCitizen, family?: string) {
  const { name, personality, abilities, favoriteFamily, lines } = profileFor(citizen.templateKey);
  const score = family === undefined ? null : matchScore(citizen.templateKey, family);
  const mood = score === null ? null : score >= 4 ? 'happy' : score <= 2 ? 'unhappy' : 'neutral';
  return { id: citizen.id, templateKey: citizen.templateKey, name, personality, abilities, favoriteFamily, lines,
    status: citizen.status, buildingId: citizen.buildingId, matchScore: score, mood };
}

import {
  AliyunAdapter,
  BaijiahaoAdapter,
  BilibiliAdapter,
  CSDNAdapter,
  CnblogsAdapter,
  Cto51Adapter,
  DoubanAdapter,
  EastmoneyAdapter,
  ImoocAdapter,
  JuejinAdapter,
  OschinaAdapter,
  SegmentfaultAdapter,
  SohuAdapter,
  WeiboAdapter,
  WeixinAdapter,
  WoshipmAdapter,
  XueqiuAdapter,
  YuqueAdapter,
  ZhihuAdapter,
  type PlatformAdapter,
} from '@wechatsync/core'
import type { NodeRuntime } from './node-runtime'

type AdapterConstructor = new () => PlatformAdapter

const ADAPTER_CONSTRUCTORS: ReadonlyMap<string, AdapterConstructor> = new Map<
  string,
  AdapterConstructor
>([
  ['weixin', WeixinAdapter],
  ['zhihu', ZhihuAdapter],
  ['juejin', JuejinAdapter],
  ['csdn', CSDNAdapter],
  ['weibo', WeiboAdapter],
  ['bilibili', BilibiliAdapter],
  ['baijiahao', BaijiahaoAdapter],
  ['yuque', YuqueAdapter],
  ['douban', DoubanAdapter],
  ['sohu', SohuAdapter],
  ['xueqiu', XueqiuAdapter],
  ['woshipm', WoshipmAdapter],
  ['51cto', Cto51Adapter],
  ['imooc', ImoocAdapter],
  ['oschina', OschinaAdapter],
  ['segmentfault', SegmentfaultAdapter],
  ['cnblogs', CnblogsAdapter],
  ['eastmoney', EastmoneyAdapter],
  ['aliyun', AliyunAdapter],
])

export const SUPPORTED_NODE_PLATFORMS: readonly string[] = Object.freeze([
  'weixin',
  'zhihu',
  'juejin',
  'csdn',
  'weibo',
  'bilibili',
  'baijiahao',
  'yuque',
  'douban',
  'sohu',
  'xueqiu',
  'woshipm',
  '51cto',
  'imooc',
  'oschina',
  'segmentfault',
  'cnblogs',
  'eastmoney',
  'aliyun',
])

export async function createNodeAdapter(
  platform: string,
  runtime: NodeRuntime,
): Promise<PlatformAdapter> {
  const AdapterCtor = ADAPTER_CONSTRUCTORS.get(platform)
  if (!AdapterCtor) {
    throw new Error(
      `Unsupported Node platform adapter: "${platform}". Supported platforms (${SUPPORTED_NODE_PLATFORMS.length}): ${SUPPORTED_NODE_PLATFORMS.join(', ')}`,
    )
  }

  const adapter = new AdapterCtor()
  await adapter.init(runtime)
  return adapter
}

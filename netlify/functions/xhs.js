// 小红书读取后端（Netlify Function 版）
// 对外接口：POST /api/xhs-card | /api/xhs-images | /api/xhs-search

const API_KEY = (process.env.TIKHUB_API_KEY || "").trim();

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const CH = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function J(d, s) {
  return {
    statusCode: s || 200,
    headers: Object.assign({ "Content-Type": "application/json" }, CH),
    body: JSON.stringify(d),
  };
}

function bodyOf(event) {
  try {
    return JSON.parse(event.body || "{}");
  } catch (e) {
    return {};
  }
}

function extractTitle(title, desc) {
  if (title) return title;
  if (!desc) return "";
  var clean = desc.replace(/\[话题\]/g, "").trim();
  if (clean.length > 30) clean = clean.slice(0, 30) + "...";
  return clean;
}

exports.handler = async function (event) {
  if (event.httpMethod === "OPTIONS")
    return { statusCode: 204, headers: CH, body: "" };

  var q = event.queryStringParameters || {};
  var p = event.path || "";
  var action = q.action || "";

  if (action === "card" || p.indexOf("xhs-card") !== -1) return handleCard(event);
  if (action === "images" || p.indexOf("xhs-images") !== -1) return handleImages(event);
  if (action === "search" || p.indexOf("xhs-search") !== -1) return handleSearch(event);
  return J({ ok: false, error: "未知接口", path: p }, 404);
};

async function handleCard(event) {
  try {
    var b = bodyOf(event);
    var noteId = b.noteId || "";
    var shareText = b.shareText || "";
    var shareUrl = "";
    var xsecToken = b.xsecToken || "";
    var commentCount = b.commentCount || 10;
    var commentSort = b.commentSort || "latest_v2";
    var fetchCommentFlag = b.fetchComments !== false;

    if (!noteId && shareText) {
      var m1 = shareText.match(/https?:\/\/xhslink\.cn\/[a-zA-Z0-9/]+/);
      if (m1) shareUrl = m1[0];
      var m2 = shareText.match(
        /xiaohongshu\.com\/(explore|discovery\/item)\/([a-zA-Z0-9]+)/
      );
      if (m2) noteId = m2[2];
    }
    if (!shareUrl && !noteId) return J({ ok: false, error: "缺少参数" });
    if (!xsecToken) {
      var tm = String(shareUrl || shareText).match(/xsec_token=([A-Za-z0-9_\-%=]+)/);
      if (tm) xsecToken = decodeURIComponent(tm[1]);
    }

    // 短链只有 shareUrl 时先解析出 noteId（PGY 接口只吃 note_id），顺手把 xsec_token 也取回来
    if (shareUrl && (!noteId || !xsecToken)) {
      try {
        var rr = await fetch(shareUrl, {
          headers: { "User-Agent": UA },
          redirect: "follow",
        });
        var finalUrl = rr.url || "";
        var nm = finalUrl.match(/xiaohongshu\.com\/(?:explore|discovery\/item)\/([a-zA-Z0-9]+)/);
        if (!noteId && nm) noteId = nm[1];
        var tm = finalUrl.match(/xsec_token=([A-Za-z0-9_\-%=]+)/);
        if (!xsecToken && tm) {
          xsecToken = decodeURIComponent(tm[1]);
        }
      } catch (e) {}
    }
    if (!noteId && shareUrl) {
      try {
        noteId = await resolveNoteId(shareUrl);
      } catch (e) {}
    }

    var note = null;
    // 优先 PGY（app_v2 端点已失效，直连也被风控）
    if (API_KEY && noteId) {
      try {
        note = await fetchPgyNote(noteId);
      } catch (e) {}
    }
    // 兜底：旧的 app_v2（当前大面积 400，保留以防恢复）
    if (!note && API_KEY) {
      try {
        note = await fetchTikHubImage(noteId, shareUrl || shareText);
      } catch (e) {}
    }
    if (!note) {
      try {
        note = await fetchDirect(noteId, shareUrl);
      } catch (e) {}
    }
    if (!note)
      return J({
        ok: false,
        error: API_KEY ? "无法获取笔记" : "未配置 TIKHUB_API_KEY，且直连抓取已失效",
      });

    var rid = note.noteId || noteId;
    if (rid && fetchCommentFlag && API_KEY) {
      try {
        var cmts = await fetchPgyComments(rid, commentCount);
        if (!cmts || cmts.length === 0)
          cmts = await fetchComments(rid, commentCount, commentSort);
        if (cmts && cmts.length > 0) note.comments = cmts;
      } catch (e) {}
    }
    if (rid && API_KEY && !note.likedCount && !note.collectedCount) {
      try {
        await fillInteractCounts(note, rid, xsecToken);
      } catch (e) {}
    }
    if (note.type === "video" && !note.videoUrl && rid && API_KEY) {
      try {
        note.videoUrl = await fetchTikHubVideo(rid);
      } catch (e) {}
    }
    return J({ ok: true, note: note, source: note._source || "unknown" });
  } catch (e) {
    return J({ ok: false, error: e.message });
  }
}

async function handleImages(event) {
  try {
    var b = bodyOf(event);
    if (!b.urls) return J({ ok: false, error: "缺少urls" });
    var rs = await Promise.all(
      b.urls.slice(0, 10).map(async function (u) {
        try {
          var rp = await fetch(u, {
            headers: {
              "User-Agent": UA,
              Referer: "https://www.xiaohongshu.com/",
            },
          });
          if (!rp.ok) return null;
          var buf = await rp.arrayBuffer();
          var bytes = new Uint8Array(buf);
          var bin = "";
          for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return {
            url: u,
            base64: Buffer.from(bytes).toString("base64"),
            mime: rp.headers.get("content-type") || "image/webp",
          };
        } catch (e) {
          return null;
        }
      })
    );
    return J({ ok: true, images: rs.filter(Boolean) });
  } catch (e) {
    return J({ ok: false, error: e.message });
  }
}

async function handleSearch(event) {
  try {
    var b = bodyOf(event);
    var keyword = b.keyword || "";
    var count = b.count || 5;
    if (!keyword) return J({ ok: false, error: "缺少keyword" });
    if (!API_KEY) return J({ ok: false, error: "搜索功能需要TikHub API Key" });

    var items = await doSearch(keyword);
    if ((!items || items.length === 0) && keyword.length > 4) {
      items = await doSearch(keyword.substring(0, Math.ceil(keyword.length / 2)));
    }
    if ((!items || items.length === 0) && keyword.length > 2) {
      items = await doSearch(keyword.substring(0, 2));
    }
    if (!items || items.length === 0) return J({ ok: false, error: "没有找到相关内容" });

    var results = items
      .slice(0, count)
      .map(function (item) {
        var note = item.note || {};
        var imgs = (note.images_list || [])
          .map(function (i) {
            return i.url || i.original || "";
          })
          .filter(Boolean);
        return {
          noteId: note.id || "",
          title: extractTitle(note.title, note.desc),
          author:
            (note.user &&
              (note.user.nickname || note.user.nickName || note.user.name)) ||
            "",
          desc: (note.desc || "").replace(/\[话题\]/g, "").trim(),
          cover: imgs[0] || "",
          imageCount: imgs.length,
          likedCount: note.liked_count || 0,
          commentCount: note.comments_count || 0,
          collectedCount: note.collected_count || 0,
          type: note.type || "normal",
          url: "https://www.xiaohongshu.com/explore/" + (note.id || ""),
        };
      })
      .filter(function (r) {
        return r.noteId;
      });
    return J({ ok: true, results: results, total: items.length });
  } catch (e) {
    return J({ ok: false, error: e.message });
  }
}

async function doSearch(keyword) {
  try {
    var u =
      "https://api.tikhub.dev/api/v1/xiaohongshu/app_v2/search_notes?keyword=" +
      encodeURIComponent(keyword) +
      "&page=1&sort_type=general";
    var rp = await fetch(u, { headers: { Authorization: "Bearer " + API_KEY } });
    var d = await rp.json();
    if (d.code !== 200 || !d.data || !d.data.data) return null;
    return d.data.data.items || [];
  } catch (e) {
    return null;
  }
}

async function fetchDirect(noteId, shareUrl) {
  if (!noteId && shareUrl) {
    var r = await fetch(shareUrl, {
      headers: { "User-Agent": UA },
      redirect: "follow",
    });
    var m = r.url.match(/xiaohongshu\.com\/(explore|discovery\/item)\/([a-zA-Z0-9]+)/);
    if (m) noteId = m[2];
    if (!noteId) return null;
    return parsePage(await r.text(), noteId, r.url);
  }
  if (noteId) {
    var r2 = await fetch("https://www.xiaohongshu.com/explore/" + noteId, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
      redirect: "follow",
    });
    return parsePage(await r2.text(), noteId, r2.url);
  }
  return null;
}

function parsePage(html, noteId, finalUrl) {
  var m = html.match(/window\.__INITIAL_STATE__\s*=\s*(.+?)<\/script>/s);
  if (!m) return null;
  var state;
  try {
    state = new Function("return " + m[1].trim().replace(/;$/, ""))();
  } catch (e) {
    try {
      state = JSON.parse(
        m[1].replace(/\\u002F/g, "/").replace(/:\s*undefined/g, ":null").trim().replace(/;$/, "")
      );
    } catch (e2) {
      return null;
    }
  }
  var nd = null;
  if (state.noteData) {
    nd =
      (state.noteData.data && state.noteData.data.noteData) ||
      (state.noteData.normalNotePreloadData && state.noteData.normalNotePreloadData.noteData) ||
      null;
    if (!nd && state.noteData.data && typeof state.noteData.data === "object") {
      for (var k of Object.keys(state.noteData.data)) {
        if (state.noteData.data[k] && state.noteData.data[k].title) {
          nd = state.noteData.data[k];
          break;
        }
      }
    }
  }
  if (!nd && state.note && state.note.noteDetailMap) {
    var ks = Object.keys(state.note.noteDetailMap);
    if (ks[0]) nd = state.note.noteDetailMap[ks[0]].note;
  }
  if (!nd || (!nd.title && !nd.desc)) return null;

  var author = "";
  if (nd.user) author = nd.user.nickName || nd.user.nickname || nd.user.name || nd.user.nick_name || "";
  if (!author && nd.noteUser) author = nd.noteUser.nickName || nd.noteUser.nickname || nd.noteUser.name || "";
  if (!author && state.user) author = state.user.nickName || state.user.nickname || state.user.name || "";
  if (!author) {
    var am =
      html.match(/name="author"[^>]+content="([^"]*)"/) ||
      html.match(/content="([^"]*)"[^>]+name="author"/);
    if (am) author = am[1];
  }

  var rawDesc = nd.desc || "";
  var title = extractTitle(nd.title, rawDesc);
  var imgs = (nd.imageList || [])
    .map(function (i) {
      if (i.infoList && i.infoList.length > 0) {
        var best =
          i.infoList.find(function (x) {
            return x.imageScene === "WB_DFT";
          }) || i.infoList[i.infoList.length - 1];
        if (best && best.url) {
          var u = best.url;
          if (u.startsWith("//")) u = "https:" + u;
          return u;
        }
      }
      var u2 = i.urlDefault || i.url || "";
      if (u2.startsWith("//")) u2 = "https:" + u2;
      return u2;
    })
    .filter(Boolean);

  var videoUrl = null;
  if (nd.video) {
    try {
      videoUrl =
        (nd.video.media &&
          nd.video.media.stream &&
          nd.video.media.stream.h264 &&
          nd.video.media.stream.h264[0] &&
          (nd.video.media.stream.h264[0].masterUrl ||
            nd.video.media.stream.h264[0].master_url)) ||
        null;
      if (!videoUrl && nd.video.consumer && nd.video.consumer.originVideoKey)
        videoUrl = "https://sns-video-bd.xhscdn.com/" + nd.video.consumer.originVideoKey;
      if (!videoUrl) videoUrl = nd.video.url || null;
    } catch (e) {}
  }

  var cmts = [];
  var cd = (state.commentData && state.commentData.comments) || [];
  if (Array.isArray(cd))
    cd.slice(0, 10).forEach(function (c) {
      cmts.push({
        user: (c.userInfo && (c.userInfo.nickName || c.userInfo.nickname)) || "匿名",
        content: c.content || "",
        ipLocation: c.ipLocation || "",
        likeCount: c.likeCount || 0,
      });
    });

  return {
    _source: "direct",
    noteId: noteId,
    title: title,
    author: author,
    desc: rawDesc.replace(/\[话题\]/g, "").trim(),
    images: imgs,
    imageCount: imgs.length,
    likedCount: (nd.interactInfo && nd.interactInfo.likedCount) || 0,
    commentCount: (nd.interactInfo && nd.interactInfo.commentCount) || 0,
    collectedCount: (nd.interactInfo && nd.interactInfo.collectedCount) || 0,
    comments: cmts,
    type: nd.type || (videoUrl ? "video" : "normal"),
    videoUrl: videoUrl,
    url: finalUrl || "https://www.xiaohongshu.com/explore/" + noteId,
  };
}

async function resolveNoteId(shareUrl) {
  if (!shareUrl) return "";
  var direct = String(shareUrl).match(
    /xiaohongshu\.com\/(?:explore|discovery\/item)\/([0-9a-f]{16,})/
  );
  if (direct) return direct[1];
  try {
    var r = await fetch(shareUrl, {
      redirect: "manual",
      headers: { "User-Agent": UA },
    });
    var loc = r.headers.get("location") || "";
    var m1 = loc.match(/([0-9a-f]{24})/);
    if (m1) return m1[1];
    if (r.status === 200) {
      var t = await r.text();
      var m2 = t.match(
        /xiaohongshu\.com\/(?:explore|discovery\/item)\/([0-9a-f]{16,})/
      );
      if (m2) return m2[1];
    }
  } catch (e) {}
  return "";
}

// pgy 的笔记详情不带点赞/收藏/评论，要另外补。
// 先试 app_v2 的「用户已发布笔记」列表（带 interact_info 三项都有），失败再退到 pgy 博主笔记（只有收藏与互动总数）。
function toNum(v) {
  if (typeof v === "number") return v;
  if (!v) return 0;
  var t = String(v).trim();
  var m = t.match(/^([0-9]+(?:\.[0-9]+)?)(万|w|W)?$/);
  if (!m) return parseInt(t, 10) || 0;
  var n = parseFloat(m[1]);
  return m[2] ? Math.round(n * 10000) : Math.round(n);
}

function pickNum(obj, keys) {
  for (var i = 0; i < keys.length; i++) {
    var v = obj[keys[i]];
    if (v !== undefined && v !== null && v !== "") return toNum(v);
  }
  return null;
}

// 带 xsec_token 的网页直连：有 token 时小红书会吐出完整 __INITIAL_STATE__（含 interactInfo），
// 没有 token 只回一百多字节的空壳——这就是之前直连失败的原因。
async function fetchDirectWithToken(noteId, xsecToken) {
  if (!noteId || !xsecToken) return null;
  var u =
    "https://www.xiaohongshu.com/discovery/item/" +
    noteId +
    "?xsec_source=app_share&xsec_token=" +
    xsecToken;
  var r = await fetch(u, {
    headers: {
      "User-Agent": UA,
      Accept: "text/html",
      "Accept-Language": "zh-CN,zh;q=0.9",
    },
    redirect: "follow",
  });
  if (!r.ok) throw new Error("direct+token HTTP " + r.status);
  return parsePage(await r.text(), noteId, r.url);
}

async function fetchWebV3Detail(noteId, xsecToken) {
  var u =
    "https://api.tikhub.io/api/v1/xiaohongshu/web_v3/fetch_note_detail?note_id=" +
    encodeURIComponent(noteId) +
    "&xsec_token=" +
    encodeURIComponent(xsecToken);
  var r = await fetch(u, { headers: { Authorization: "Bearer " + API_KEY } });
  if (!r.ok) throw new Error("web_v3 HTTP " + r.status);
  var d = await r.json();
  var data = (d && d.data) || null;
  if (!data) return null;
  var info = data.interact_info || data.interactInfo || (data.note && (data.note.interact_info || data.note.interactInfo)) || null;
  if (!info) return null;
  return {
    likedCount: pickNum(info, ["liked_count", "likedCount"]),
    collectedCount: pickNum(info, ["collected_count", "collectedCount"]),
    commentCount: pickNum(info, ["comment_count", "commentCount"]),
    source: "web_v3",
  };
}

// pgy 的笔记详情不带点赞/收藏/评论。要补只能走 web_v3，而它必须要分享链接里的 xsec_token。
// 没有 token 就直接放弃——不拿会计费的接口去盲试（pgy 博主笔记空结果同样扣费）。
async function fillInteractCounts(note, noteId, xsecToken) {
  if (!xsecToken) {
    note._countsError = "无 xsec_token，跳过互动数补全";
    return null;
  }
  var res = null;
  try {
    var direct = await fetchDirectWithToken(noteId, xsecToken);
    if (direct && (direct.likedCount || direct.collectedCount || direct.commentCount)) {
      res = {
        likedCount: direct.likedCount,
        collectedCount: direct.collectedCount,
        commentCount: direct.commentCount,
        source: "direct+token",
      };
    } else {
      note._countsError = "direct+token: 无互动数";
    }
  } catch (e) {
    note._countsError = "direct+token: " + (e && e.message);
  }
  if (!res) try {
    res = await fetchWebV3Detail(noteId, xsecToken);
    if (!res) note._countsError = ((note._countsError || "") + " | web_v3: 无 interact_info");
  } catch (e) {
    note._countsError = ((note._countsError || "") + " | web_v3: " + (e && e.message));
  }
  if (!res) return null;
  // 页面里是字符串，统一转数字；小红书对未登录访客不给收藏数（空串），这种就保留原值不覆盖。
  var liked = toNum(res.likedCount);
  var collected = toNum(res.collectedCount);
  var comments = toNum(res.commentCount);
  if (liked > 0) note.likedCount = liked;
  if (collected > 0) note.collectedCount = collected;
  if (comments > 0) note.commentCount = comments;
  note._countsSource = res.source;
  return res;
}

async function fetchPgyNote(noteId) {
  var r = await fetch(
    "https://api.tikhub.dev/api/v1/xiaohongshu/pgy/get_note_detail",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ note_id: noteId }),
    }
  );
  var d = await r.json();
  var n = d && d.data && d.data.data;
  if (!d || d.code !== 200 || !n)
    throw new Error((d && d.message) || "PGY 笔记接口失败");

  var rawDesc = n.content || "";
  var imgs = (n.imagesList || [])
    .map(function (i) {
      return i.url || i.original || "";
    })
    .filter(Boolean);

  var videoUrl = null;
  if (n.videoInfo) {
    var vi = n.videoInfo;
    videoUrl = vi.videoUrl || vi.url || null;
    if (!videoUrl) {
      var js = JSON.stringify(vi).replace(/\\u002F/g, "/");
      var vm = js.match(/"(https?:[^"]+\.mp4[^"]*)"/);
      if (vm) videoUrl = vm[1];
    }
    if (videoUrl && videoUrl.indexOf("http://") === 0)
      videoUrl = "https://" + videoUrl.slice(7);
  }

  return {
    _source: "pgy",
    noteId: n.noteId || noteId,
    title: extractTitle(n.title, rawDesc),
    author: (n.userInfo && n.userInfo.nickName) || n.name || "",
    desc: rawDesc.replace(/\[话题\]/g, "").trim(),
    images: imgs,
    imageCount: imgs.length,
    likedCount: n.likeNum || 0,
    commentCount: n.cmtNum || 0,
    collectedCount: n.favNum || 0,
    userId: (n.userInfo && (n.userInfo.userId || n.userInfo.user_id || n.userInfo.userid)) || n.userId || "",
    comments: [],
    tags: [],
    type: videoUrl ? "video" : n.type === 2 ? "video" : "normal",
    videoUrl: videoUrl,
    url:
      n.noteLink || "https://www.xiaohongshu.com/explore/" + (n.noteId || noteId),
  };
}

async function fetchPgyComments(noteId, count) {
  var r = await fetch(
    "https://api.tikhub.dev/api/v1/xiaohongshu/pgy/get_note_comments",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ note_id: noteId }),
    }
  );
  var d = await r.json();
  var arr = d && d.data && d.data.data;
  if (!Array.isArray(arr)) return [];
  var limit = count || 10;
  var out = [];
  function who(bundle, c) {
    var um = (bundle && bundle.userMap) || {};
    var hit = um[String(c.userIdStr || c.userId)] || {};
    return hit.userNickName || hit.nickName || "匿名";
  }
  for (var i = 0; i < arr.length && out.length < limit; i++) {
    var x = arr[i];
    var c = x.comment || x;
    if (c.content)
      out.push({
        user: who(x, c),
        content: c.content,
        ipLocation: "",
        likeCount: c.likeCount || 0,
      });
    var subs = x.l1L2Comments || [];
    for (var j = 0; j < subs.length && out.length < limit; j++) {
      var sc = subs[j].comment || subs[j];
      if (sc.content)
        out.push({
          user: who(x, sc) + "（回复）",
          content: sc.content,
          ipLocation: "",
          likeCount: sc.likeCount || 0,
        });
    }
  }
  return out;
}

async function fetchTikHubImage(noteId, shareText) {
  var u = "https://api.tikhub.dev/api/v1/xiaohongshu/app_v2/get_image_note_detail?";
  if (noteId) u += "note_id=" + encodeURIComponent(noteId);
  else {
    var m = String(shareText || "").match(/https?:\/\/xhslink\.cn\/[a-zA-Z0-9/]+/);
    u += "share_text=" + encodeURIComponent(m ? m[0] : shareText);
  }
  var r = await fetch(u, { headers: { Authorization: "Bearer " + API_KEY } });
  var d = await r.json();
  if (d.code !== 200 || !d.data || !d.data.success)
    throw new Error(d.message || "API失败");

  var n = d.data.data[0].note_list[0];
  var rawDesc = n.desc || "";
  var title = extractTitle(n.title, rawDesc);
  var imgs = (n.images_list || []).map(function (i) {
    return i.url || i.original || "";
  }).filter(Boolean);
  var tags = (n.hash_tag || []).map(function (t) {
    return t.name;
  }).filter(Boolean);

  return {
    _source: "tikhub",
    noteId: n.id || noteId || "",
    title: title,
    author: (n.user && (n.user.nickname || n.user.nickName)) || "",
    desc: rawDesc.replace(/\[话题\]/g, "").trim(),
    images: imgs,
    imageCount: imgs.length,
    likedCount: n.liked_count || 0,
    commentCount: n.comments_count || 0,
    collectedCount: n.collected_count || 0,
    comments: [],
    tags: tags,
    type: n.type || "normal",
    videoUrl: null,
    url: (n.share_info && n.share_info.link) || "",
  };
}

var PM = {
  Beijing: "北京", Tianjin: "天津", Shanghai: "上海", Chongqing: "重庆", Hebei: "河北",
  Shanxi: "山西", Liaoning: "辽宁", Jilin: "吉林", Heilongjiang: "黑龙江", Jiangsu: "江苏",
  Zhejiang: "浙江", Anhui: "安徽", Fujian: "福建", Jiangxi: "江西", Shandong: "山东",
  Henan: "河南", Hubei: "湖北", Hunan: "湖南", Guangdong: "广东", Hainan: "海南",
  Sichuan: "四川", Guizhou: "贵州", Yunnan: "云南", Shaanxi: "陕西", Gansu: "甘肃",
  Qinghai: "青海", Taiwan: "台湾", "Inner Mongolia": "内蒙古", Guangxi: "广西",
  Tibet: "西藏", Ningxia: "宁夏", Xinjiang: "新疆", "Hong Kong": "香港", Macao: "澳门",
};

async function fetchComments(noteId, count, sort) {
  var u =
    "https://api.tikhub.dev/api/v1/xiaohongshu/app_v2/get_note_comments?note_id=" +
    encodeURIComponent(noteId) +
    "&index=0&sort_strategy=" +
    encodeURIComponent(sort);
  var r = await fetch(u, { headers: { Authorization: "Bearer " + API_KEY } });
  var d = await r.json();
  if (d.code !== 200 || !d.data || !d.data.data) return [];
  var cmts = d.data.data.comments || [];
  return cmts.slice(0, count).map(function (c) {
    var loc = c.ip_location || "";
    if (loc && PM[loc]) loc = PM[loc];
    return {
      user:
        (c.user && c.user.nickname) ||
        (c.user_info && (c.user_info.nickname || c.user_info.nickName)) ||
        "匿名",
      content: c.content || "",
      ipLocation: loc,
      likeCount: c.like_count || 0,
    };
  });
}

async function fetchTikHubVideo(noteId) {
  var u =
    "https://api.tikhub.dev/api/v1/xiaohongshu/app_v2/get_video_note_detail?note_id=" +
    encodeURIComponent(noteId);
  var r = await fetch(u, { headers: { Authorization: "Bearer " + API_KEY } });
  var d = await r.json();
  if (d.code !== 200 || !d.data || !d.data.success)
    throw new Error(d.message || "视频API失败");
  var s = JSON.stringify(d.data);
  var i = s.indexOf("master_url");
  if (i === -1) return null;
  var m = s.substring(i).match(/master_url":"([^"]+)"/);
  return m ? m[1] : null;
}
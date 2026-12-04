(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LGStream = api;
}(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  function validateSource(raw) {
    var value = String(raw || '').trim();
    if (!value || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null;
    try {
      var parsed = new URL(value);
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return null;
      // Preserve signed path/query bytes; URL is used only to validate the scheme and authority.
      return value;
    } catch (_) { return null; }
  }


  function nativeHlsPlaylist(source) {
    if (!validateSource(source)) return null;
    try {
      var playlist = new URL(source);
      if (playlist.pathname !== '/get.php' || playlist.username || playlist.password || playlist.hash) return null;
      if (playlist.searchParams.getAll('username').length !== 1 || playlist.searchParams.getAll('password').length !== 1) return null;
      if (!playlist.searchParams.get('username') || !playlist.searchParams.get('password')) return null;
      return playlist;
    } catch (_) { return null; }
  }

  function nativeHlsSource(source, playlistSource) {
    var playlist = nativeHlsPlaylist(playlistSource);
    if (!playlist || !validateSource(source)) return source;
    try {
      var stream = new URL(source);
      // The stream server may differ from the list server (measured on a second
      // provider). The HLS path stays on the stream's own server, and only when
      // its path carries this account's own name and password.
      if (stream.username || stream.password || stream.search || stream.hash) return source;
      var shortPath = stream.pathname.match(/^\/([^/]+)\/([^/]+)\/(\d+)$/);
      var livePath = stream.pathname.match(/^\/live\/([^/]+)\/([^/]+)\/(\d+)\.ts$/);
      var parts = shortPath || livePath;
      if (!parts) return source;
      if (decodeURIComponent(parts[1]) !== playlist.searchParams.get('username') ||
          decodeURIComponent(parts[2]) !== playlist.searchParams.get('password')) return source;
      stream.pathname = '/live/' + parts[1] + '/' + parts[2] + '/' + parts[3] + '.m3u8';
      return stream.href;
    } catch (_) { return source; }
  }

  function qualityLabel(width, height) {
    var edge = Math.max(Number(width) || 0, Number(height) || 0);
    var shortEdge = Math.min(Number(width) || 0, Number(height) || 0);
    if (!edge || !shortEdge) return '';
    if (shortEdge >= 2160 || edge >= 3840) return '4K';
    if (shortEdge >= 1440 || edge >= 2560) return 'QHD';
    if (shortEdge >= 1080 || edge >= 1920) return 'FHD';
    if (shortEdge >= 720 || edge >= 1280) return 'HD';
    return 'SD';
  }

  function buildSectionIndex(entries, include, order) {
    var all = [];
    var groups = [];
    var byGroup = Object.create(null);
    var visit = function (entry, index) {
      if (!include(entry, index)) return;
      all.push(index);
      var group = entry.group || '';
      if (!group) return;
      if (!byGroup[group]) { byGroup[group] = []; groups.push(group); }
      byGroup[group].push(index);
    };
    if (order) { for (var position = 0; position < order.length; position += 1) visit(entries[order[position]], order[position]); }
    else entries.forEach(visit);
    return { all: all, groups: groups, byGroup: byGroup };
  }

  var catalogBrands = [
    ['bein', /be[._-]?in(?:[ ._-]*(?:sports?|movies))?|be\s+in[ ._-]+sports?|بي(?:\s+[إأا]|[إأ])ن(?:\s+(?:سبورتس?|موفيز))?/],
    ['ssc', /ssc|[إا]س\s+[إا]س\s+سي/], ['mbc', /mbc|[إا]م\s+بي\s+سي/],
    ['osn', /osn/], ['sky', /sky/], ['rotana', /rotana|روتانا/],
    ['shahid', /shahid|شاهد/], ['starzplay', /starzplay|ستارزبلاي/],
    ['jazeera', /(?:al[ ._-]+)?jazeera|الجزيرة/], ['shasha', /shasha|شاشا/]
  ];
  var catalogBrandPattern = new RegExp('(?:^|[^\\p{L}\\p{N}])(?:' + catalogBrands.map(function (brand) { return '(?<' + brand[0] + '>' + brand[1].source + ')'; }).join('|') + ')(?=$|[^\\p{L}])', 'iu');
  var sportsGroupCode = /(?:^|[\s|:_-])sp(?=$|[\s|:_-])/i;
  var catalogWords = {
    'BEIN SPORTS NEWS': 'beIN سبورت الإخبارية', 'BEIN SPORTS': 'beIN سبورت',
    'BEIN SPORT': 'beIN سبورت', 'BEIN MOVIES': 'beIN موفيز',
    'ENGLISH PREMIER LEAGUE': 'الدوري الإنجليزي الممتاز', 'PREMIER LEAGUE': 'الدوري الممتاز',
    'UEFA CHAMPIONS LEAGUE': 'UEFA دوري أبطال أوروبا', 'CHAMPIONS LEAGUE': 'دوري الأبطال',
    'COPA AMERICA': 'كوبا أمريكا', 'ALRABIAA SPORTS': 'الرابعة الرياضية',
    'AL JAZEERA': 'الجزيرة', 'AL KASS': 'الكأس', 'AL FAJER NEWS': 'الفجر الإخبارية', 'AL FAJER': 'الفجر',
    'ARABIC ENTERTAINMENT': 'ترفيه عربي', 'BBC WORLD NEWS': 'BBC وورلد نيوز',
    'SKY SPORTS MAIN EVENT': 'SKY رياضة الحدث الرئيسي', 'SPORTS MAIN EVENT': 'رياضة الحدث الرئيسي',
    'KANAL D': 'كانال D',
    'NATIONAL GEOGRAPHIC': 'ناشيونال جيوغرافيك', 'ANIMAL PLANET': 'أنيمال بلانيت',
    SPORTS: 'رياضة', SPORT: 'رياضة', SP: 'رياضة', NEWS: 'أخبار', KIDS: 'أطفال', MOVIES: 'أفلام', MOVIE: 'أفلام',
    SERIES: 'مسلسلات', DOCUMENTARY: 'وثائقي', DOCUMENTARIES: 'وثائقي',
    CINEMA: 'سينما', CINEMAX: 'سينماكس', FILMS: 'أفلام', FILM: 'أفلام', SINEMA: 'سينما',
    PREMIUM: 'بريميوم', EXTRA: 'إكسترا', XTRA: 'إكسترا', ACTION: 'أكشن', DRAMA: 'دراما',
    MASR: 'مصر', IRAQ: 'العراق', BOLLYWOOD: 'بوليوود', COMEDY: 'كوميديا',
    ALRABIAA: 'الرابعة', RABIAA: 'الرابعة', SHASHA: 'شاشا', SHAHID: 'شاهد',
    KASS: 'الكأس', JAZEERA: 'الجزيرة', THMANYAH: 'ثمانية', STARZPLAY: 'ستارزبلاي',
    ROTANA: 'روتانا', SHOOF: 'شوف', ALWAN: 'ألوان', MAJESTIC: 'ماجستيك',
    PLATINUM: 'بلاتينيوم', INTERNATIONAL: 'دولية', ENTERTAINMENT: 'ترفيه',
    ARABIC: 'عربي', ARAB: 'عربي', ENGLISH: 'إنجليزي', FRANSA: 'فرنسا', FRENCH: 'فرنسي',
    FRANCE: 'فرنسا', GERMANY: 'ألمانيا', GERMAN: 'ألماني', ITALY: 'إيطاليا', ITALIAN: 'إيطالي',
    SPAIN: 'إسبانيا', SPANISH: 'إسباني', TURKEY: 'تركيا', TURKISH: 'تركي',
    JORDAN: 'الأردن', OMAN: 'عمان', EGYPT: 'مصر', SAUDI: 'السعودية', KUWAIT: 'الكويت',
    LEBANON: 'لبنان', SYRIA: 'سوريا', PALESTINE: 'فلسطين', MOROCCO: 'المغرب',
    TUNISIA: 'تونس', ALGERIA: 'الجزائر', SUDAN: 'السودان', LIBYA: 'ليبيا',
    BLUE: 'بلو', SOLO: 'سولو', MEDIA: 'ميديا', RELAX: 'ريلاكس', GLOBAL: 'جلوبال', MUSLIM: 'مسلم',
    CHANNELS: 'قنوات', CHANNEL: 'قناة', PROGRAM: 'برنامج', PROGRAMS: 'برامج', MUSIC: 'موسيقى', FAMILY: 'عائلة',
    DISCOVERY: 'ديسكفري', EUROSPORT: 'يوروسبورت', DISNEY: 'ديزني', NETFLIX: 'نتفليكس',
    NICKELODEON: 'نيكلوديون', CARTOON: 'كرتون', NICK: 'نيك', BOOMERANG: 'بوميرانغ',
    VIAPLAY: 'فيابلاي', VIASAT: 'فياسات', POLSAT: 'بولسات', PINK: 'بينك', ROYA: 'رؤيا',
    ZIGGO: 'زيغو', SONY: 'سوني', PLUTO: 'بلوتو', TELEMUNDO: 'تيليموندو',
    AMAZON: 'أمازون', PRIME: 'برايم', CANAL: 'كانال', KANAL: 'قناة', ARENA: 'أرينا',
    LEAGUE: 'دوري', PREMIER: 'ممتاز', CHAMPIONS: 'أبطال', BUNDESLIGA: 'الدوري الألماني',
    FOOTBALL: 'كرة القدم', BASKETBALL: 'كرة السلة', HANDBALL: 'كرة اليد', VOLLEYBALL: 'الكرة الطائرة',
    LALIGA: 'الدوري الإسباني', LIGA: 'دوري', TENNIS: 'تنس', GOLF: 'غولف', RACING: 'سباقات',
    EVENTS: 'فعاليات', EVENT: 'فعالية', LIVE: 'مباشر', WORLD: 'العالم', NETWORK: 'شبكة',
    PLUS: 'بلس', SUPER: 'سوبر', SELECT: 'مختارة', PREMIERE: 'عرض أول', CLASSIC: 'كلاسيك',
    HISTORY: 'تاريخ', CRIME: 'جريمة', WILD: 'برية', NATURE: 'طبيعة', SCIENCE: 'علوم',
    INVESTIGATION: 'تحقيقات', ANIMATION: 'رسوم متحركة', JUNIOR: 'جونيور', BABY: 'بيبي',
    RADIO: 'راديو', QURAN: 'قرآن', DOROS: 'دروس', FOOD: 'طبخ', BACKUP: 'احتياط'
  };
  function catalogWordPattern(word) { return word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ ._-]+'); }
  var catalogTranslation = new RegExp('(^|[^\\p{L}])(' + Object.keys(catalogWords).sort(function (a, b) { return b.length - a.length; }).map(catalogWordPattern).join('|') + ')(?=$|[^\\p{L}])', 'giu');

  function catalogBrand(match) { return Object.keys(match.groups).find(function (brand) { return !!match.groups[brand]; }); }
  function catalogPrefix(name, match) { return name.slice(0, match.index).replace(/^[\s|:_-]+|[\s|:_-]+$/g, ''); }
  function shortCountryPrefix(prefix) { return /^(?:[A-Z]{2}|ARA|ENG|FRA|GER|SPA|TUR|KSA)(?:[\s|:_-]+(?:[A-Z]{2}|ARA|ENG|FRA|GER|SPA|TUR|KSA))*$/.test(prefix); }
  function translatedCatalogText(value) {
    return (value.match(/[a-z]+/gi) || []).every(function (word) { return word.length <= 3 || /^(?:bein|uefa|hevc)$/i.test(word) || /^[A-Z]{2,5}$/.test(word); });
  }
  function deduplicateCatalogName(value) {
    var output = []; var previous = ''; var closingToSkip = 0;
    value.split(/([\s|:·\/_،؛()-]+)/).forEach(function (part) {
      if (!part) return;
      if (/^[\s|:·\/_،؛()-]+$/.test(part)) {
        if (closingToSkip) part = part.replace(/\)/g, function (closing) { if (!closingToSkip) return closing; closingToSkip -= 1; return ''; });
        if (part) output.push(part);
        return;
      }
      var word = normalizeCatalogSearch(part);
      if (word.length >= 3 && word === previous && /\p{L}/u.test(part) && !/\d/.test(part)) {
        while (output.length && /^[\s|:·\/_،؛()-]+$/.test(output[output.length - 1])) closingToSkip += (output.pop().match(/\(/g) || []).length;
        return;
      }
      output.push(part); previous = word;
    });
    return output.join('').replace(/^[\s|:·\/_،؛-]+|[\s|:·\/_،؛-]+$/g, '').replace(/\s+/g, ' ');
  }
  function catalogBrandLabel(brand, spelling) {
    if (brand === 'bein') return 'beIN';
    if ((brand === 'ssc' || brand === 'mbc') && /[\u0600-\u06ff]/.test(spelling)) return brand.toUpperCase();
    return arabicCatalogName(spelling) || spelling;
  }

  function arabicCatalogName(name) {
    name = name || '';
    var translated = name.replace(catalogTranslation, function (match, prefix, word, offset) {
      var key = word.toUpperCase().replace(/[ ._-]+/g, ' ');
      var label = catalogWords[key];
      return prefix + label + (/\d/.test(name.charAt(offset + match.length)) ? ' ' : '');
    });
    translated = deduplicateCatalogName(translated);
    return translated === name || !translatedCatalogText(translated) ? '' : translated;
  }

  function arabicGroupName(name) {
    var match = catalogBrandPattern.exec(name);
    if (!match) {
      var translated = arabicCatalogName(name);
      return translated;
    }
    var brand = catalogBrand(match);
    var spelling = match.groups[brand];
    var suffix = name.slice(match.index + match[0].length);
    if (brand === 'bein' && /movies|موفيز/i.test(spelling)) suffix = 'أفلام ' + suffix;
    if (brand === 'bein' || brand === 'ssc') suffix = suffix.replace(/(?:^|[\s|:_-])(?:sports?|سبورتس?|رياضة|channels?)(?=$|[\s|:_-])/gi, ' ');
    var quality = catalogQuality(name);
    suffix = stripCatalogQuality(suffix, quality).replace(/^[\s|:_-]+|[\s|:_-]+$/g, '');
    var label = catalogBrandLabel(brand, spelling) + (suffix ? ' ' + (arabicCatalogName(suffix) || suffix) : '');
    var prefix = stripCatalogQuality(catalogPrefix(name, match), quality).replace(/^[\s|:_-]+|[\s|:_-]+$/g, '');
    if (sportsGroupCode.test(prefix)) { label += ' · رياضة'; prefix = prefix.replace(sportsGroupCode, ' ').replace(/^[\s|:_-]+|[\s|:_-]+$/g, ''); }
    if (prefix && !shortCountryPrefix(prefix)) label = (arabicCatalogName(prefix) || prefix) + ' · ' + label;
    label = label.replace(/\s+/g, ' ');
    return deduplicateCatalogName(label + (quality.length ? ' · ' + quality.join('/') : ''));
  }

  function catalogQuality(name) { return (name.match(/\b(?:SD|HD|FHD|UHD|4K|8K|HEVC)\b/gi) || []).map(function (value) { return value.toUpperCase(); }).filter(function (value, index, values) { return values.indexOf(value) === index; }); }
  function stripCatalogQuality(name, quality) {
    quality.forEach(function (value) { name = name.replace(new RegExp('\\b' + value + '\\b', 'gi'), ' '); });
    return name;
  }
  function channelTitle(name) {
    return stripCatalogQuality(name || '', catalogQuality(name || '')).replace(/\(\s*[\/|,-]*\s*\)|\[\s*[\/|,-]*\s*\]/g, ' ').replace(/^[\s|:\/_-]+|[\s|:\/_-]+$/g, '').replace(/\s+/g, ' ');
  }
  function pictureScale(mode, videoWidth, videoHeight, hostWidth, hostHeight) {
    if (mode === 'contain') return 1;
    var cover = 1;
    if (videoWidth > 0 && videoHeight > 0 && hostWidth > 0 && hostHeight > 0) {
      var relativeAspect = (videoWidth / videoHeight) / (hostWidth / hostHeight);
      cover = Math.max(relativeAspect, 1 / relativeAspect);
    }
    var zoom = mode === 'zoom125' ? 1.25 : mode === 'zoom135' ? 1.35 : 1;
    return Math.min(4, cover * zoom);
  }
  function compactChannelName(name, group) {
    var match = catalogBrandPattern.exec(name || '');
    if (!match) return arabicCatalogName(name);
    var brand = catalogBrand(match); var spelling = match.groups[brand];
    var groupMatch = catalogBrandPattern.exec(group || '');
    var ownGroup = groupMatch && catalogBrand(groupMatch) === brand;
    var suffix = name.slice(match.index + match[0].length);
    if (brand === 'bein' && /movies|موفيز/i.test(spelling)) suffix = 'أفلام ' + suffix;
    var groupQuality = catalogQuality(group || '');
    if (ownGroup && groupQuality.length === 1) suffix = stripCatalogQuality(suffix, groupQuality);
    var prefix = catalogPrefix(name, match);
    if (ownGroup && prefix === catalogPrefix(group, groupMatch)) prefix = '';
    var label = [prefix, catalogBrandLabel(brand, spelling), (arabicCatalogName(suffix) || suffix).trim()].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    label = deduplicateCatalogName(label);
    return label === name ? '' : label;
  }

  function groupDisplayNames(groups) {
    var names = new Map(); var counts = new Map();
    groups.forEach(function (group) {
      var label = arabicGroupName(group) || group;
      names.set(group, label); counts.set(label, (counts.get(label) || 0) + 1);
    });
    names.forEach(function (label, group) {
      if (label !== group && counts.get(label) > 1) {
        var match = catalogBrandPattern.exec(group);
        var prefix = match && group.slice(0, match.index).replace(/^[\s|:_-]+|[\s|:_-]+$/g, '');
        if (prefix) names.set(group, deduplicateCatalogName(label + ' · ' + prefix));
      }
    });
    var resolvedCounts = new Map();
    names.forEach(function (label) { resolvedCounts.set(label, (resolvedCounts.get(label) || 0) + 1); });
    var versions = new Map();
    names.forEach(function (label, group) {
      if (resolvedCounts.get(label) < 2) return;
      var version = (versions.get(label) || 0) + 1; versions.set(label, version);
      names.set(group, label + ' (' + version + ')');
    });
    return names;
  }

  function groupFamilyName(name) {
    var label = name.replace(/[a-z]+/gi, function (word) {
      var key = word.toUpperCase();
      return Object.prototype.hasOwnProperty.call(catalogWords, key) ? catalogWords[key] : word;
    });
    label = deduplicateCatalogName(label);
    return normalizeCatalogSearch(label).replace(/\b(?:sd|hd|fhd|uhd|4k|8k|hevc)\b/g, '').replace(/\b(?:sp|sports?)\b/g, 'رياضة').replace(/سبورتس?/g, 'رياضة').replace(/\bmovies?\b/g, 'افلام').replace(/[\s|:/_-]+/g, ' ').trim();
  }

  function orderedCatalogGroups(groups) {
    var families = new Map();
    var runs = [];
    groups.forEach(function (group) {
      var match = catalogBrandPattern.exec(group);
      // Remove quality tokens only. Country, language and content words keep their identity.
      var family = match ? 'brand:' + catalogBrand(match) : 'name:' + (groupFamilyName(group) || group);
      if (!families.has(family)) {
        var run = [];
        families.set(family, run);
        runs.push(run);
      }
      families.get(family).push(group);
    });
    return runs.flatMap(function (run) {
      if (run.length < 2) return run;
      var genreOrder = ['sports', 'movies', 'news', 'kids', 'documentary', 'other'];
      var genres = new Map();
      run.forEach(function (group) {
        var genre = sportsGroupCode.test(group) ? 'sports' : groupCategory(group);
        if (!genres.has(genre)) genres.set(genre, []);
        genres.get(genre).push(group);
      });
      var byGenre = [];
      genreOrder.forEach(function (genre) { if (genres.has(genre)) byGenre.push.apply(byGenre, genres.get(genre)); });
      var versions = new Map();
      byGenre.forEach(function (group) {
        var key = groupFamilyName(group);
        if (!versions.has(key)) versions.set(key, []);
        versions.get(key).push(group);
      });
      return Array.from(versions.values()).flat();
    });
  }

  // candidates (optional): indexes known to contain a prefix of query, from a
  // previous result's `matched`; narrowing a query then rescans only those.
  function searchCatalog(entries, query, sectionForIndex, limit, liveIndexes, candidates) {
    var counts = { tv: 0, movies: 0, series: 0 };
    var matches = { tv: [], movies: [], series: [] };
    var searchArabic = /[\u0600-\u06ff]/.test(query);
    var normalizedQuery = normalizeCatalogSearch(query);
    var queryWords = normalizedQuery.match(/[\u0600-\u06ff]+/g) || [];
    var compactBrand = catalogBrandPattern.exec(query);
    var hints = searchArabic && normalizedQuery.length >= 2 ? Object.keys(catalogWords).filter(function (word) {
      var labelWords = normalizeCatalogSearch(catalogWords[word]).match(/[\u0600-\u06ff]+/g) || [];
      return queryWords.some(function (queryWord) { return labelWords.some(function (labelWord) { return labelWord.indexOf(queryWord) >= 0 || queryWord.indexOf(labelWord) >= 0; }); });
    }) : [];
    var patterns = hints.map(catalogWordPattern);
    if (compactBrand) patterns.push(catalogBrands.find(function (brand) { return brand[0] === catalogBrand(compactBrand); })[1].source);
    var aliasHint = patterns.length ? new RegExp(patterns.join('|'), 'iu') : null;
    // A series is one result: its provider group holds all of its episodes, so
    // episodes collapse to the first one of each series (the card shows the series).
    var seenSeries = Object.create(null);
    function collect(index, section) {
      if (!matches[section]) return;
      if (section === 'series') {
        var seriesKey = entries[index].group ? 'g' + entries[index].group : 'i' + index;
        if (seenSeries[seriesKey]) return;
        seenSeries[seriesKey] = true;
      }
      counts[section] += 1;
      var list = matches[section];
      if (list.length < limit || index < list[list.length - 1]) {
        list.push(index); list.sort(function (a, b) { return a - b; });
        if (list.length > limit) list.pop();
      }
    }
    var matched = [];
    var groupMatches = Object.create(null);
    function groupMatch(group) {
      if (!group) return false;
      if (!(group in groupMatches)) groupMatches[group] = group.toLocaleLowerCase().indexOf(query) >= 0;
      return groupMatches[group];
    }
    function direct(index) {
      if ((entries[index].name || '').toLocaleLowerCase().indexOf(query) < 0) {
        // An episode also matches through its series name (the group).
        if (!groupMatch(entries[index].group) || sectionForIndex(index) !== 'series') return;
        matched.push(index); collect(index, 'series'); return;
      }
      matched.push(index); collect(index, sectionForIndex(index));
    }
    if (candidates) candidates.forEach(direct);
    else for (var position = 0; position < entries.length; position++) direct(position);
    function matchAlias(index) {
      var name = entries[index].name || '';
      if (name.toLocaleLowerCase().indexOf(query) >= 0 || sectionForIndex(index) !== 'tv' || !aliasHint.test(name)) return;
      var full = arabicCatalogName(name) || name;
      var compact = compactChannelName(name, '') || name;
      if (normalizeCatalogSearch(full).indexOf(normalizedQuery) >= 0 || normalizeCatalogSearch(compact).indexOf(normalizedQuery) >= 0) collect(index, 'tv');
    }
    if (aliasHint) {
      if (liveIndexes) liveIndexes.forEach(matchAlias);
      else entries.forEach(function (_, index) { matchAlias(index); });
    }
    return { counts: counts, matches: matches, matched: matched };
  }

  function normalizeCatalogSearch(value) {
    return value.toLocaleLowerCase().replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/[٠-٩]/g, function (digit) { return String(digit.charCodeAt(0) - 0x0660); }).replace(/[\u0640\u064b-\u065f]/g, '').replace(/سبورتس/g, 'سبورت');
  }

  // A YouTube video id, alone or inside a watch/share link.
  function youtubeId(value) {
    var match = /^(?:https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|tv\?(?:.*&)?v=)|youtu\.be\/))?([A-Za-z0-9_-]{11})(?:[?&#].*)?$/.exec(String(value || '').trim());
    return match ? match[1] : '';
  }
  // Opens the YouTube TV app directly on one video.
  function youtubeVideoTarget(id) { id = youtubeId(id); return id ? 'https://www.youtube.com/tv?v=' + id : null; }
  function youtubeSearchTarget(name, year) {
    var title = String(name || '').trim().replace(/\s+/g, ' ');
    var releaseYear = String(year || '').trim();
    if (!title) return null;
    var titleAndYear = title;
    if (releaseYear && !(new RegExp('(^|\\D)' + releaseYear.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\D|$)')).test(title)) titleAndYear += ' ' + releaseYear;
    return 'https://www.youtube.com/tv?launch=voice&vq=' + encodeURIComponent('Search for ' + titleAndYear + ' on YouTube');
  }

  function createSwitchScheduler(commit, timers, delay) {
    timers = timers || {
      setTimeout: function (callback, delay) { return setTimeout(callback, delay); },
      clearTimeout: function (handle) { clearTimeout(handle); }
    };
    delay = delay === undefined ? 120 : delay;
    var pending = null;
    var revision = 0;
    function cancel() {
      revision += 1;
      if (pending !== null) timers.clearTimeout(pending);
      pending = null;
    }
    return {
      request: function (value) {
        cancel();
        var ownRevision = revision;
        pending = timers.setTimeout(function () {
          if (revision !== ownRevision) return;
          pending = null;
          commit(value);
        }, delay);
      },
      immediate: function (value) { cancel(); commit(value); },
      cancel: cancel
    };
  }

  function createPlayer(options) {
    var generation = 0;
    var active = null;
    var now = options.now || function () { return performance.now(); };
    var emit = options.onState || function () {};
    var timers = options.timers || {
      setTimeout: function (callback, delay) { return setTimeout(callback, delay); },
      clearTimeout: function (handle) { clearTimeout(handle); }
    };
    var startupTimeoutMs = options.startupTimeoutMs || 15000;
    // After the first progress, a stream that shows no media-time change for
    // this long (outside pause/seek) is reported as 'stall-timeout'. Short
    // waits that recover on their own are left alone.
    var stallTimeoutMs = options.stallTimeoutMs || 15000;
    var stallCheckMs = options.stallCheckMs || 2500;
    function snapshot(entry) {
      return {
        channel: entry.channel,
        state: entry.state,
        playingMs: entry.playingMs,
        sourceMs: entry.sourceMs,
        metadataMs: entry.metadataMs,
        progressMs: entry.progressMs,
        firstFrameMs: entry.firstFrameMs,
        frameApi: entry.frameApi,
        stalls: entry.stalls,
        stallMs: Math.round(entry.stallMs),
        width: entry.video.videoWidth || 0,
        height: entry.video.videoHeight || 0,
        errorCode: entry.errorCode || 0
      };
    }
    function notify(entry) { if (active === entry) emit(snapshot(entry)); }
    function clearStartup(entry) {
      if (entry.startupTimer !== null) timers.clearTimeout(entry.startupTimer);
      entry.startupTimer = null;
    }
    function clearStall(entry) {
      if (entry.stallTimer !== null) timers.clearTimeout(entry.stallTimer);
      entry.stallTimer = null;
    }
    function armStall(entry) {
      if (!entry.watchStall || entry.stallTimer !== null) return;
      if (entry.lastProgressAt === null) entry.lastProgressAt = now();
      entry.stallTimer = timers.setTimeout(function check() {
        entry.stallTimer = null;
        if (active !== entry || entry.state === 'ended') return;
        var video = entry.video;
        if (video.paused || video.seeking || entry.seekInProgress) entry.lastProgressAt = now();
        else if (now() - entry.lastProgressAt >= stallTimeoutMs) { fail(entry, 'stall-timeout'); return; }
        entry.stallTimer = timers.setTimeout(check, stallCheckMs);
      }, stallCheckMs);
    }
    function finishWait(entry) {
      if (entry.waitingSince !== null) {
        entry.stallMs += now() - entry.waitingSince;
        entry.waitingSince = null;
      }
    }
    function fail(entry, state) {
      finishWait(entry);
      entry.state = state;
      var failed = snapshot(entry);
      release();
      emit(failed);
    }
    function play(entry) {
      var revision = ++entry.playRevision;
      var promise = entry.video.play();
      if (promise && promise.catch) promise.catch(function () {
        if (active !== entry || entry.playRevision !== revision) return;
        fail(entry, 'play-rejected');
      });
    }
    function armStartup(entry) {
      clearStartup(entry);
      if (entry.progressMs !== null || entry.firstFrameMs !== null) return;
      var revision = ++entry.startupRevision;
      entry.startupTimer = timers.setTimeout(function () {
        if (active !== entry || entry.startupRevision !== revision || entry.startupTimer === null || entry.progressMs !== null || entry.firstFrameMs !== null) return;
        fail(entry, 'startup-timeout');
      }, startupTimeoutMs);
    }
    function release() {
      generation += 1;
      var old = active;
      active = null;
      if (!old) return;
      clearStartup(old); clearStall(old);
      old.listeners.forEach(function (item) { old.video.removeEventListener(item[0], item[1]); });
      if (old.frameHandle !== null && old.video.cancelVideoFrameCallback) old.video.cancelVideoFrameCallback(old.frameHandle);
      old.video.pause();
      old.video.removeAttribute('src');
      old.video.load();
      options.unmountVideo(old.video);
    }
    function start(source, channel, requestedAt, startOptions) {
      var valid = validateSource(source);
      if (!valid) { release(); emit({ state: 'error', channel: channel }); return false; }
      release();
      var ownGeneration = generation;
      var video = options.createVideo();
      var started = now();
      var entry = {
        video: video, channel: channel, state: 'loading', started: started, playingMs: null,
        requested: typeof requestedAt === 'number' && isFinite(requestedAt) && requestedAt <= started ? requestedAt : started,
        sourceMs: null, metadataMs: null,
        progressMs: null, lastMediaTime: 0, lastProgressAt: null, stallTimer: null, watchStall: !!(startOptions && startOptions.watchStall), startupTimer: null, startupRevision: 0, playRevision: 0,
        firstFrameMs: null, frameApi: typeof video.requestVideoFrameCallback === 'function',
        frameHandle: null, listeners: [], stalls: 0, stallMs: 0, waitingSince: null, seekInProgress: false, seekMediaTime: null, errorCode: 0
      };
      active = entry;
      function validEntry() { return active === entry && generation === ownGeneration; }
      function on(name, callback) {
        var guarded = function () { if (validEntry()) callback(); };
        video.addEventListener(name, guarded);
        entry.listeners.push([name, guarded]);
      }
      on('playing', function () {
        entry.seekInProgress = false; entry.seekMediaTime = null;
        if (entry.playingMs === null) {
          entry.playingMs = Math.round(now() - entry.requested);
          entry.lastMediaTime = video.currentTime || 0;
        }
        finishWait(entry); entry.state = 'playing'; notify(entry);
      });
      on('timeupdate', function () {
        var mediaTime = video.currentTime;
        if (entry.seekInProgress && entry.seekMediaTime !== null && !video.paused && !video.seeking && isFinite(mediaTime) && mediaTime > entry.seekMediaTime) {
          entry.seekInProgress = false; entry.seekMediaTime = null;
        }
        if (entry.playingMs === null || video.paused || video.seeking || !isFinite(mediaTime)) return;
        if (entry.progressMs === null) {
          if (mediaTime > entry.lastMediaTime) {
            entry.progressMs = Math.round(now() - entry.requested);
            entry.lastProgressAt = now();
            clearStartup(entry); armStall(entry); notify(entry);
          }
        } else if (mediaTime !== entry.lastMediaTime) entry.lastProgressAt = now();
        entry.lastMediaTime = mediaTime;
      });
      on('seeking', function () {
        // Seeking and its refill are user-requested work, not playback stalls.
        finishWait(entry); entry.seekInProgress = true; entry.seekMediaTime = null;
      });
      on('seeked', function () { if (entry.seekInProgress) entry.seekMediaTime = video.currentTime; });
      on('waiting', function () {
        if (!entry.seekInProgress && !video.seeking && entry.playingMs !== null && entry.waitingSince === null) {
          entry.waitingSince = now(); entry.stalls += 1;
        }
        entry.state = 'waiting'; notify(entry);
      });
      on('pause', function () {
        if (!video.paused) return;
        clearStartup(entry); finishWait(entry); entry.state = 'paused'; notify(entry);
      });
      on('ended', function () { clearStartup(entry); finishWait(entry); entry.state = 'ended'; notify(entry); });
      on('loadedmetadata', function () {
        if (entry.metadataMs === null) entry.metadataMs = Math.round(now() - entry.requested);
        notify(entry);
      });
      on('resize', function () { notify(entry); });
      on('error', function () {
        var code = video.error && video.error.code;
        entry.errorCode = typeof code === 'number' && code >= 1 && code <= 4 ? code : 0;
        fail(entry, 'error');
      });
      options.mountVideo(video);
      video.src = valid;
      entry.sourceMs = Math.round(now() - entry.requested);
      if (entry.frameApi) {
        entry.frameHandle = video.requestVideoFrameCallback(function () {
          if (!validEntry()) return;
          entry.firstFrameMs = Math.round(now() - entry.requested);
          clearStartup(entry); armStall(entry);
          notify(entry);
        });
      }
      notify(entry);
      armStartup(entry);
      video.load();
      play(entry);
      return true;
    }
    return {
      start: start,
      stop: function () { release(); emit({ state: 'idle' }); },
      pause: function () {
        if (!active) return;
        active.playRevision += 1;
        clearStartup(active);
        active.video.pause();
      },
      resume: function () {
        var entry = active;
        if (!entry) return;
        armStartup(entry);
        play(entry);
      },
      toggle: function () { if (active) { if (active.video.paused) this.resume(); else this.pause(); } }
    };
  }
  var categoryRules = [['sports', /(?:^|[\s|:_-])(?:(?:ال)?رياض(?:ة|ية)|سبورتس?)(?=$|[\s|:_\d-])|\bsports?(?=\b|\d)/], ['movies', /أفلام|افلام|سينما|موفيز|\bmovies?(?=\b|\d)|\bcinema\b/], ['news', /أخبار|اخبار|الإخبارية|\bnews\b/], ['kids', /أطفال|اطفال|كرتون|\bkids?\b|\bchildren\b/], ['documentary', /وثائق|\bdocumentar(?:y|ies)\b/]];
  function nameCategory(name) {
    var text = String(name || '').toLowerCase();
    var matches = categoryRules.filter(function (rule) { return rule[1].test(text); });
    return matches.length === 1 ? matches[0][0] : matches.length ? 'other' : null;
  }
  function groupCategory(name) {
    var category = nameCategory(name);
    return category || (sportsGroupCode.test(name || '') ? 'sports' : 'other');
  }
  function channelCategory(name) {
    var category = nameCategory(name);
    if (category) return category === 'other' ? null : category;
    var text = String(name || '');
    if (/(?:^|[^\p{L}\p{N}])(?:ssc(?:[ ._-]*extra)?|be[._-]?in|بي(?:\s+[إأا]|[إأ])ن|[إا]س\s+[إا]س\s+سي)[ ._-]*\d+(?=$|[^\p{L}])/iu.test(text)) return 'sports';
    if (/(?:^|[^\p{L}\p{N}])(?:mbc|[إا]م\s+بي\s+سي)[ ._-]*(?:2|max|action|bollywood|ماكس|أكشن|بوليوود)(?=$|[^\p{L}\p{N}])/iu.test(text) || /روتانا\s+سينما/i.test(text)) return 'movies';
    return null;
  }

  // Stable identity of a catalogue item that survives provider refreshes:
  // the numeric stream id at the end of an Xtream-style path, tagged with
  // its section. Other URLs fall back to a 32-bit hash; the key is never a
  // URL and cannot be turned back into one.
  var KEY_SPACE = 4294967296;
  // Runs over every catalogue item, so it avoids regular expressions.
  function entryKey(url) {
    url = String(url || '');
    var end = url.length; var query = url.indexOf('?'); var hashAt = url.indexOf('#');
    if (query >= 0) end = query; if (hashAt >= 0 && hashAt < end) end = hashAt;
    var lower = url.indexOf('/series/') >= 0 || url.indexOf('/movie/') >= 0 || url.indexOf('/SERIES/') >= 0 || url.indexOf('/MOVIE/') >= 0 ? url.toLowerCase() : url;
    var section = lower.indexOf('/series/') >= 0 ? 3 : lower.indexOf('/movie/') >= 0 ? 2 : 1;
    var start = url.lastIndexOf('/', end - 1) + 1; var value = 0; var length = 0;
    for (var at = start; at < end; at += 1) {
      var code = url.charCodeAt(at);
      if (code === 46 && length) break;
      if (code < 48 || code > 57 || length >= 9) { length = -1; break; }
      value = value * 10 + code - 48; length += 1;
    }
    if (length > 0) return section * KEY_SPACE + value;
    var hash = 2166136261;
    for (var index = 0; index < url.length; index += 1) { hash ^= url.charCodeAt(index); hash = Math.imul(hash, 16777619) >>> 0; }
    return (section + 3) * KEY_SPACE + hash;
  }
  // Provider serial (Xtream stream id) for movies/series; panels assign ids in
  // the order items are added, so a larger id is usually a newer addition.
  function providerSerial(key) {
    var section = Math.floor(Number(key) / KEY_SPACE);
    return section === 2 || section === 3 ? Number(key) - section * KEY_SPACE : null;
  }
  // Release year written in a title, e.g. "Name (2021)" or "Name - 2021".
  function titleYear(name, now) {
    name = String(name || ''); var latest = (now || new Date()).getFullYear() + 1;
    var match = /[(\[]\s*((?:19|20)\d{2})\s*[)\]]/.exec(name) || /(?:^|[\s\-–|])((?:19|20)\d{2})\s*$/.exec(name);
    var year = match ? Number(match[1]) : 0;
    return year >= 1900 && year <= latest ? year : 0;
  }
  function sortedKeys(keys) { return Float64Array.from(keys).sort(); }
  function hasSortedKey(sorted, key) {
    var low = 0; var high = sorted.length - 1;
    while (low <= high) { var middle = (low + high) >>> 1; var value = sorted[middle]; if (value === key) return true; if (value < key) low = middle + 1; else high = middle - 1; }
    return false;
  }
  // Flags items whose key was not in the previous refresh key list.
  function newItemFlags(keys, previousSorted) {
    var flags = new Uint8Array(keys.length); var count = 0;
    if (!previousSorted || !previousSorted.length) return { flags: flags, count: 0 };
    for (var index = 0; index < keys.length; index += 1) if (!hasSortedKey(previousSorted, keys[index])) { flags[index] = 1; count += 1; }
    return { flags: flags, count: count };
  }
  // Move the items of block (kept in their current relative order) so the
  // block starts at position `to` of the list without them.
  function moveBlock(list, block, to) {
    var chosen = new Set(block); var moving = []; var rest = [];
    list.forEach(function (item) { (chosen.has(item) ? moving : rest).push(item); });
    to = Math.max(0, Math.min(rest.length, to));
    return rest.slice(0, to).concat(moving, rest.slice(to));
  }
  // One master order per section: groups (new groups first, then the saved
  // order, then the default provider-family order) and, inside each group,
  // new items first, then the saved order, then provider order.
  function buildDisplayOrder(entries, sectionOf, options) {
    options = options || {};
    var keys = options.keys; var fresh = options.newFlags; var custom = options.custom || {};
    var groupOrder = custom.groupOrder || {}; var channelOrder = custom.channelOrder || {};
    var result = {};
    ['tv', 'movies', 'series'].forEach(function (section) { result[section] = { groups: [], byGroup: new Map(), order: null, newCount: 0, newGroups: new Set() }; });
    for (var index = 0; index < entries.length; index += 1) {
      var own = result[sectionOf(index)]; if (!own) continue;
      var group = entries[index].group || '';
      var members = own.byGroup.get(group);
      if (!members) { members = []; own.byGroup.set(group, members); own.groups.push(group); }
      members.push(index);
      if (fresh && fresh[index]) own.newCount += 1;
    }
    Object.keys(result).forEach(function (section) {
      var own = result[section];
      var named = own.groups.filter(function (group) { return group; });
      var defaults = (options.orderGroups || function (groups) { return groups; })(named);
      var saved = Array.isArray(groupOrder[section]) ? groupOrder[section] : [];
      var present = new Set(named); var placed = new Set(); var ordered = [];
      saved.forEach(function (group) { if (present.has(group) && !placed.has(group)) { placed.add(group); ordered.push(group); } });
      defaults.forEach(function (group) { if (!placed.has(group)) { placed.add(group); ordered.push(group); } });
      if (fresh) {
        named.forEach(function (group) { if (own.byGroup.get(group).every(function (item) { return fresh[item]; })) own.newGroups.add(group); });
        // A new group the owner already placed keeps its place.
        var leading = function (group) { return own.newGroups.has(group) && saved.indexOf(group) < 0; };
        if (own.newGroups.size) ordered = ordered.filter(leading).concat(ordered.filter(function (group) { return !leading(group); }));
      }
      if (own.byGroup.has('')) ordered.push('');
      var order = [];
      ordered.forEach(function (group) {
        var members = own.byGroup.get(group); var savedKeys = channelOrder[section + '\u0001' + group];
        if (keys && Array.isArray(savedKeys) && savedKeys.length) {
          // The owner's arrangement wins; items it does not mention yet go
          // first when new, otherwise after it in provider order.
          var byKey = new Map(); members.forEach(function (item) { if (!byKey.has(keys[item])) byKey.set(keys[item], item); });
          var used = new Set(); var arranged = [];
          savedKeys.forEach(function (key) { var item = byKey.get(key); if (item !== undefined && !used.has(item)) { used.add(item); arranged.push(item); } });
          var before = []; var after = [];
          members.forEach(function (item) { if (!used.has(item)) (fresh && fresh[item] ? before : after).push(item); });
          members = before.concat(arranged, after);
        } else if (fresh) members = members.filter(function (item) { return fresh[item]; }).concat(members.filter(function (item) { return !fresh[item]; }));
        own.byGroup.set(group, members);
        for (var position = 0; position < members.length; position += 1) order.push(members[position]);
      });
      own.groups = ordered; own.order = Int32Array.from(order);
    });
    return result;
  }
  // Provider details for one movie (Xtream get_vod_info), built from the saved
  // get.php source; requested only when that movie's details open.
  function vodInfoUrl(playlistSource, movieUrl) {
    var playlist = nativeHlsPlaylist(playlistSource);
    var match = /\/movie\/[^/?#]+\/[^/?#]+\/(\d{1,9})\.[A-Za-z0-9]{1,8}(?:[?#]|$)/i.exec(String(movieUrl || ''));
    if (!playlist || !match) return null;
    var info = new URL('/player_api.php', playlist.origin);
    info.searchParams.set('username', playlist.searchParams.get('username'));
    info.searchParams.set('password', playlist.searchParams.get('password'));
    info.searchParams.set('action', 'get_vod_info'); info.searchParams.set('vod_id', match[1]);
    return info.href;
  }
  // Keep only short plain-text fields from the provider reply.
  function vodDetails(reply) {
    var info = reply && typeof reply === 'object' && reply.info && typeof reply.info === 'object' && !Array.isArray(reply.info) ? reply.info : null;
    if (!info) return null;
    function text(value, max) {
      if (typeof value === 'number' && isFinite(value)) value = String(value);
      if (typeof value !== 'string') return '';
      value = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      return value.length > max ? value.slice(0, max - 1) + '…' : value;
    }
    var rating = Number(text(info.rating, 8));
    var year = /(?:19|20)\d{2}/.exec(text(info.year, 12) || text(info.releasedate, 24));
    var duration = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text(info.duration, 12));
    var minutes = duration ? Number(duration[1]) * 60 + Number(duration[2]) : 0;
    var details = {
      plot: text(info.plot || info.description, 900),
      rating: rating > 0 && rating <= 10 ? String(Math.round(rating * 10) / 10) : '',
      year: year ? year[0] : '',
      genre: text(info.genre, 120),
      minutes: minutes > 0 && minutes < 1000 ? minutes : 0,
      director: text(info.director, 120),
      cast: text(info.cast, 200),
      tmdb: /^\d{1,9}$/.test(text(info.tmdb_id, 12)) ? text(info.tmdb_id, 12) : '',
      youtube: youtubeId(text(info.youtube_trailer, 120))
    };
    return details.plot || details.rating || details.year || details.genre || details.minutes || details.director || details.cast ? details : null;
  }
  // Picture and sound of one movie from the provider reply (get_vod_info):
  // height * 8 + flags (1 HDR, 2 Dolby Vision, 4 Atmos). 0 when the reply has none.
  var QUALITY_HDR = 1, QUALITY_DV = 2, QUALITY_ATMOS = 4;
  function vodQuality(reply) {
    var info = reply && typeof reply === 'object' && reply.info && typeof reply.info === 'object' ? reply.info : null;
    var video = info && info.video && typeof info.video === 'object' ? info.video : null;
    var audio = info && info.audio && typeof info.audio === 'object' ? info.audio : null;
    if (!video && !audio) return 0;
    var width = video ? Number(video.width) || 0 : 0; var height = video ? Number(video.height) || 0 : 0;
    // Wide films (e.g. 3840x1600) count by width.
    if (width >= 3200 && height < 2000) height = 2160; else if (width >= 1800 && height < 1000) height = 1080; else if (width >= 1200 && height < 700) height = 720;
    height = Math.max(0, Math.min(4320, Math.round(height)));
    var flags = 0; var text = function (value) { return typeof value === 'string' ? value.toLowerCase() : ''; };
    var transfer = video ? text(video.color_transfer) : '';
    if (transfer === 'smpte2084' || transfer === 'arib-std-b67') flags |= QUALITY_HDR;
    var tag = video ? text(video.codec_tag_string) : '';
    var side = video && Array.isArray(video.side_data_list) ? JSON.stringify(video.side_data_list).toLowerCase() : '';
    if (tag === 'dvh1' || tag === 'dvhe' || tag === 'dav1' || side.indexOf('dovi') >= 0 || side.indexOf('dolby vision') >= 0) flags |= QUALITY_DV;
    if (audio && (text(audio.profile).indexOf('atmos') >= 0 || text(audio.codec_long_name).indexOf('atmos') >= 0)) flags |= QUALITY_ATMOS;
    return height * 8 + flags;
  }
  // The same code from marks in the provider title (4K, HDR, DV, Atmos); 0 when none.
  function titleQuality(name) {
    var text = String(name || ''); var height = 0; var flags = 0;
    if (/(?:^|[^a-z0-9])(?:4k|uhd|2160p?)(?![a-z0-9])/i.test(text)) height = 2160;
    else if (/(?:^|[^a-z0-9])(?:fhd|1080p?)(?![a-z0-9])/i.test(text)) height = 1080;
    else if (/(?:^|[^a-z0-9])720p?(?![a-z0-9])/i.test(text)) height = 720;
    if (/(?:^|[^a-z0-9])hdr(?:10\+?)?(?![a-z0-9])/i.test(text)) flags |= QUALITY_HDR;
    if (/(?:^|[^a-z0-9])(?:dv|dovi|dolby[ ._-]?vision)(?![a-z0-9])/i.test(text)) flags |= QUALITY_DV;
    if (/(?:^|[^a-z0-9])atmos(?![a-z0-9])/i.test(text)) flags |= QUALITY_ATMOS;
    return height * 8 + flags;
  }
  // Sort score: 4K first; within it HDR, then Dolby Vision/Atmos; then 1080, 720, the rest.
  function qualityScore(code) {
    if (!code) return null;
    var height = Math.floor(code / 8); var flags = code % 8;
    var base = height >= 2000 ? 3 : height >= 1000 ? 2 : height >= 700 ? 1 : 0;
    return base * 4 + (flags & QUALITY_HDR ? 2 : 0) + (flags & (QUALITY_DV | QUALITY_ATMOS) ? 1 : 0);
  }
  function qualityTags(code) {
    if (!code) return [];
    var height = Math.floor(code / 8); var flags = code % 8; var tags = [];
    if (height >= 2000) tags.push('4K'); else if (height >= 1000) tags.push('FHD');
    if (flags & QUALITY_HDR) tags.push('HDR'); if (flags & QUALITY_DV) tags.push('DV'); if (flags & QUALITY_ATMOS) tags.push('Atmos');
    return tags;
  }
  // OMDb (IMDb rating) — only with a key the owner created and typed on the TV.
  function validOmdbKey(key) { return /^[A-Za-z0-9]{6,20}$/.test(String(key || '').trim()); }
  // Provider titles carry language tags, quality marks and years; OMDb needs the plain title.
  function cleanTitle(name) {
    var title = String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
    title = title.replace(/\[[^\]]*\]/g, ' ').replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ');
    for (var pass = 0; pass < 2; pass += 1) title = title.replace(/^\s*(?:\|[A-Z0-9]{2,5}\|\s*|[A-Z0-9]{2,5}\s*[-:|]\s+)/, '');
    title = title.replace(/(?:^|[\s\-–|])(?:19|20)\d{2}\s*$/, ' ');
    for (var tag = 0; tag < 3; tag += 1) title = title.replace(/[\s\-|]+(?:4K|UHD|FHD|HD|HDR|SD|MULTI(?:-?SUB)?|SUB|DUB(?:BED)?|VOSTFR)\s*$/i, '');
    title = title.replace(/\s+/g, ' ').replace(/^[\s\-:|]+|[\s\-:|]+$/g, '');
    return title.length <= 120 ? title : '';
  }
  function omdbTitle(name) { var title = cleanTitle(name); return /[A-Za-z]/.test(title) ? title : ''; }
  // TMDB also finds Arabic titles.
  function tmdbTitle(name) { var title = cleanTitle(name); return /[A-Za-z؀-ۿ]/.test(title) ? title : ''; }
  function omdbUrl(key, title, year) {
    if (!validOmdbKey(key) || !title) return null;
    var url = new URL('https://www.omdbapi.com/');
    url.searchParams.set('apikey', String(key).trim()); url.searchParams.set('t', title); url.searchParams.set('type', 'movie');
    if (/^(?:19|20)\d{2}$/.test(String(year || ''))) url.searchParams.set('y', String(year));
    return url.href;
  }
  // TMDB: rating (no daily limit) and human-written overviews in the app language.
  function validTmdbKey(key) { return /^[A-Fa-f0-9]{32}$/.test(String(key || '').trim()); }
  function tmdbLanguage(lang) { return lang === 'en' ? 'en-US' : 'ar'; }
  function tmdbUrl(key, id, lang) {
    if (!validTmdbKey(key) || !/^\d{1,9}$/.test(String(id || ''))) return null;
    var url = new URL('https://api.themoviedb.org/3/movie/' + id);
    url.searchParams.set('api_key', String(key).trim()); url.searchParams.set('language', tmdbLanguage(lang));
    return url.href;
  }
  function tmdbSearchUrl(key, title, year, lang) {
    if (!validTmdbKey(key) || !title) return null;
    var url = new URL('https://api.themoviedb.org/3/search/movie');
    url.searchParams.set('api_key', String(key).trim()); url.searchParams.set('query', title);
    url.searchParams.set('include_adult', 'false'); url.searchParams.set('language', tmdbLanguage(lang));
    if (/^(?:19|20)\d{2}$/.test(String(year || ''))) url.searchParams.set('year', String(year));
    return url.href;
  }
  function tmdbPlot(reply, lang) {
    var text = reply && typeof reply === 'object' && typeof reply.overview === 'string' ? reply.overview.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (lang !== 'en' && !/[؀-ۿ]/.test(text)) return '';
    return text.slice(0, 900);
  }
  function tmdbArabicPlot(reply) { return tmdbPlot(reply, 'ar'); }
  // A movie (details or one search result) -> { id, rating, plot }. Under 5 votes
  // the rating is noise and counts as none.
  function tmdbMovie(reply, lang) {
    if (!reply || typeof reply !== 'object' || !/^\d{1,9}$/.test(String(reply.id))) return null;
    var average = Number(reply.vote_average); var votes = Number(reply.vote_count);
    return { id: String(reply.id), rating: average > 0 && average <= 10 && votes >= 5 ? average.toFixed(1) : '', plot: tmdbPlot(reply, lang) };
  }
  function tmdbVideosUrl(key, id) {
    if (!validTmdbKey(key) || !/^\d{1,9}$/.test(String(id || ''))) return null;
    var url = new URL('https://api.themoviedb.org/3/movie/' + id + '/videos');
    url.searchParams.set('api_key', String(key).trim()); url.searchParams.set('include_video_language', 'ar,en,null');
    return url.href;
  }
  // The official YouTube trailer: trailer before teaser, the app language
  // before English before others, official before fan uploads.
  function tmdbTrailer(reply, lang) {
    var videos = reply && Array.isArray(reply.results) ? reply.results : []; var best = ''; var bestScore = -1;
    for (var i = 0; i < videos.length && i < 60; i += 1) {
      var video = videos[i] || {}; var id = video.site === 'YouTube' ? youtubeId(video.key) : '';
      if (!id || (video.type !== 'Trailer' && video.type !== 'Teaser')) continue;
      var language = video.iso_639_1 === (lang === 'en' ? 'en' : 'ar') ? 2 : video.iso_639_1 === 'en' ? 1 : 0;
      var score = (video.type === 'Trailer' ? 8 : 0) + language * 2 + (video.official === true ? 1 : 0);
      if (score > bestScore) { best = id; bestScore = score; }
    }
    return best;
  }
  // Best search match: the same release year (then +-1 year); without a year, the
  // first result. No match -> null.
  function tmdbSearchResult(reply, year, lang) {
    var results = reply && Array.isArray(reply.results) ? reply.results.slice(0, 10) : [];
    var wanted = /^(?:19|20)\d{2}$/.test(String(year || '')) ? Number(year) : 0; var pick = null;
    if (!wanted) pick = results[0] || null;
    for (var near = 0; near <= 1 && !pick && wanted; near += 1) {
      for (var i = 0; i < results.length && !pick; i += 1) {
        var released = Number(String(results[i] && results[i].release_date || '').slice(0, 4));
        if (released && Math.abs(released - wanted) === near) pick = results[i];
      }
    }
    return tmdbMovie(pick, lang);
  }
  // 'limit' when the daily quota is used up, 'key' for a rejected key, '' otherwise.
  function omdbFailure(reply) {
    if (!reply || typeof reply !== 'object' || reply.Response !== 'False') return '';
    var error = String(reply.Error || '');
    return /limit/i.test(error) ? 'limit' : /api key|unauthori[sz]ed|activate/i.test(error) ? 'key' : '';
  }
  function omdbDetails(reply) {
    if (!reply || typeof reply !== 'object' || reply.Response !== 'True') return null;
    var rating = Number(reply.imdbRating); var plot = typeof reply.Plot === 'string' && reply.Plot !== 'N/A' ? reply.Plot.replace(/\s+/g, ' ').trim().slice(0, 900) : '';
    var id = typeof reply.imdbID === 'string' && /^tt\d{5,10}$/.test(reply.imdbID) ? reply.imdbID : '';
    var details = { rating: rating > 0 && rating <= 10 ? String(rating) : '', plot: plot, id: id };
    return details.rating || details.plot ? details : null;
  }
  // ---- Series -------------------------------------------------------------
  // The provider sends every episode as its own playlist item; the item's
  // group is the series. Season and episode numbers come from names such as
  // "Title.S01.E05", "Title S1E5" or "Title S01 E05".
  var episodePattern = /(?:^|[^A-Za-z0-9])S(\d{1,3})\s*[.\-_ ]?\s*E(\d{1,4})(?![0-9])/i;
  function episodeNumbers(name) {
    var match = episodePattern.exec(String(name || ''));
    return match ? { season: Number(match[1]), episode: Number(match[2]) } : null;
  }
  // Seasons in order, each with its episodes in order. Items without numbers
  // keep the provider's order in a last group (season 0).
  function seriesSeasons(entries, indexes) {
    var seasons = new Map();
    indexes.forEach(function (index, position) {
      var numbers = episodeNumbers(entries[index] && entries[index].name);
      var season = numbers ? numbers.season : 0;
      if (!seasons.has(season)) seasons.set(season, []);
      seasons.get(season).push({ index: index, season: season, episode: numbers ? numbers.episode : 0, position: position });
    });
    return Array.from(seasons.keys()).sort(function (a, b) { return (a === 0) - (b === 0) || a - b; }).map(function (season) {
      var episodes = seasons.get(season).sort(function (a, b) { return a.episode - b.episode || a.position - b.position; });
      return { season: season, episodes: episodes };
    });
  }
  function plainText(value, max) {
    if (typeof value === 'number' && isFinite(value)) value = String(value);
    if (typeof value !== 'string') return '';
    value = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
  }
  // Xtream player_api link for the saved get.php source (same account).
  function xtreamApiUrl(playlistSource, action, params) {
    var playlist = nativeHlsPlaylist(playlistSource);
    if (!playlist || !/^[a-z_]{3,40}$/.test(action)) return null;
    var url = new URL('/player_api.php', playlist.origin);
    url.searchParams.set('username', playlist.searchParams.get('username'));
    url.searchParams.set('password', playlist.searchParams.get('password'));
    url.searchParams.set('action', action);
    Object.keys(params || {}).forEach(function (name) { url.searchParams.set(name, String(params[name])); });
    return url.href;
  }
  // get_series_categories + get_series -> the compact map the TV keeps:
  // category names in the provider's order, and per series name
  // [category position or -1, series id].
  function seriesCatalog(categoriesReply, seriesReply) {
    if (!Array.isArray(categoriesReply) || !Array.isArray(seriesReply)) return null;
    var categories = []; var positions = Object.create(null);
    categoriesReply.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      var id = String(item.category_id); var name = plainText(item.category_name, 80);
      if (!name || id in positions) return;
      positions[id] = categories.length; categories.push(name);
    });
    var series = Object.create(null); var count = 0;
    seriesReply.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      var name = typeof item.name === 'string' ? item.name.trim() : ''; var id = Number(item.series_id);
      if (!name || name.length > 200 || !(id > 0 && id < 1e10) || Object.prototype.hasOwnProperty.call(series, name)) return;
      var category = String(item.category_id); series[name] = [category in positions ? positions[category] : -1, id]; count += 1;
    });
    return count ? { categories: categories, series: series } : null;
  }
  // The series section from the episode index (groups = series names): one
  // card per series (its first episode) inside the provider's categories.
  // Series the provider does not list fall into "أخرى". Without a catalogue
  // there are no category groups, only all series.
  function seriesSectionIndex(base, catalog, otherLabel) {
    var all = []; var first = Object.create(null);
    base.groups.forEach(function (name) { first[name] = base.byGroup[name][0]; all.push(first[name]); });
    var groups = []; var byGroup = Object.create(null);
    if (catalog) {
      var lists = catalog.categories.map(function () { return []; }); var other = [];
      base.groups.forEach(function (name) {
        var info = catalog.series[name.trim()];
        (info && info[0] >= 0 && lists[info[0]] ? lists[info[0]] : other).push(first[name]);
      });
      var add = function (label, list) {
        if (!list.length) return;
        if (byGroup[label]) byGroup[label] = byGroup[label].concat(list); else { groups.push(label); byGroup[label] = list; }
      };
      catalog.categories.forEach(function (label, position) { add(label, lists[position]); });
      add(otherLabel || 'أخرى', other);
    }
    return { all: all, groups: groups, byGroup: byGroup };
  }
  // get_series_info -> plot, year, genre, rating, trailer and each
  // episode's length in seconds by its stream id.
  function seriesInfo(reply) {
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
    var info = reply.info && typeof reply.info === 'object' && !Array.isArray(reply.info) ? reply.info : {};
    var durations = Object.create(null);
    var episodes = reply.episodes && typeof reply.episodes === 'object' ? reply.episodes : {};
    Object.keys(episodes).slice(0, 200).forEach(function (season) {
      (Array.isArray(episodes[season]) ? episodes[season] : []).slice(0, 3000).forEach(function (episode) {
        if (!episode || typeof episode !== 'object') return;
        var id = String(episode.id || ''); var seconds = Number(episode.info && episode.info.duration_secs);
        if (/^\d{1,10}$/.test(id) && seconds > 0 && seconds < 36000) durations[id] = Math.round(seconds);
      });
    });
    var year = /(?:19|20)\d{2}/.exec(plainText(info.releaseDate || info.release_date || '', 24));
    var rating = Number(plainText(info.rating, 8));
    return { plot: plainText(info.plot, 900), year: year ? year[0] : '', genre: plainText(info.genre, 120), rating: rating > 0 && rating <= 10 ? String(Math.round(rating * 10) / 10) : '', youtube: youtubeId(plainText(info.youtube_trailer, 120)), durations: durations };
  }
  function tmdbTvSearchUrl(key, title, lang) {
    if (!validTmdbKey(key) || !title) return null;
    var url = new URL('https://api.themoviedb.org/3/search/tv');
    url.searchParams.set('api_key', String(key).trim()); url.searchParams.set('query', title);
    url.searchParams.set('include_adult', 'false'); url.searchParams.set('language', tmdbLanguage(lang));
    return url.href;
  }
  // The first TV result -> { id, rating, plot, year }.
  function tmdbTvResult(reply, lang) {
    var pick = reply && Array.isArray(reply.results) ? reply.results[0] : null;
    var show = tmdbMovie(pick, lang); if (!show) return null;
    var year = /^(?:19|20)\d{2}/.exec(String(pick.first_air_date || ''));
    show.year = year ? year[0] : ''; return show;
  }
  function tmdbTvVideosUrl(key, id) {
    if (!validTmdbKey(key) || !/^\d{1,9}$/.test(String(id || ''))) return null;
    var url = new URL('https://api.themoviedb.org/3/tv/' + id + '/videos');
    url.searchParams.set('api_key', String(key).trim()); url.searchParams.set('include_video_language', 'ar,en,null');
    return url.href;
  }
  // Watch progress [seconds, length]: 'watched' near the end, 'partial' after
  // the first half minute, '' otherwise.
  function episodeProgress(item) {
    if (!Array.isArray(item)) return '';
    var position = Number(item[0]); var length = Number(item[1]);
    if (!(length > 0) || !(position >= 0)) return '';
    if (position / length >= 0.92 || length - position <= 90) return 'watched';
    return position >= 30 ? 'partial' : '';
  }

  // Xtream login typed on the TV becomes the same get.php playlist link.
  function xtreamPlaylistUrl(server, username, password) {
    var raw = String(server || '').trim(); username = String(username || '').trim(); password = String(password || '');
    if (!raw || !username || !password || /[\u0000-\u001f\u007f]/.test(username + password)) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) return null;
    if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
    try {
      var parsed = new URL(raw);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) return null;
      var link = new URL('/get.php', parsed.origin);
      link.searchParams.set('username', username); link.searchParams.set('password', password);
      link.searchParams.set('type', 'm3u_plus'); link.searchParams.set('output', 'ts');
      return validateSource(link.href);
    } catch (_) { return null; }
  }
  return { episodeNumbers: episodeNumbers, seriesSeasons: seriesSeasons, xtreamApiUrl: xtreamApiUrl, seriesCatalog: seriesCatalog, seriesSectionIndex: seriesSectionIndex, seriesInfo: seriesInfo, tmdbTvSearchUrl: tmdbTvSearchUrl, tmdbTvResult: tmdbTvResult, tmdbTvVideosUrl: tmdbTvVideosUrl, episodeProgress: episodeProgress, entryKey: entryKey, providerSerial: providerSerial, titleYear: titleYear, sortedKeys: sortedKeys, hasSortedKey: hasSortedKey, newItemFlags: newItemFlags, moveBlock: moveBlock, buildDisplayOrder: buildDisplayOrder, xtreamPlaylistUrl: xtreamPlaylistUrl, vodInfoUrl: vodInfoUrl, vodDetails: vodDetails, vodQuality: vodQuality, titleQuality: titleQuality, qualityScore: qualityScore, qualityTags: qualityTags, validOmdbKey: validOmdbKey, omdbTitle: omdbTitle, omdbUrl: omdbUrl, omdbDetails: omdbDetails, omdbFailure: omdbFailure, validTmdbKey: validTmdbKey, tmdbUrl: tmdbUrl, tmdbArabicPlot: tmdbArabicPlot, tmdbTitle: tmdbTitle, tmdbSearchUrl: tmdbSearchUrl, tmdbPlot: tmdbPlot, tmdbMovie: tmdbMovie, tmdbSearchResult: tmdbSearchResult, tmdbVideosUrl: tmdbVideosUrl, tmdbTrailer: tmdbTrailer, youtubeId: youtubeId, youtubeVideoTarget: youtubeVideoTarget, nativeHlsPlaylist: nativeHlsPlaylist, nativeHlsSource: nativeHlsSource, groupCategory: groupCategory, channelCategory: channelCategory, validateSource: validateSource, qualityLabel: qualityLabel, buildSectionIndex: buildSectionIndex, orderedCatalogGroups: orderedCatalogGroups, groupDisplayNames: groupDisplayNames, arabicGroupName: arabicGroupName, arabicCatalogName: arabicCatalogName, compactChannelName: compactChannelName, channelTitle: channelTitle, pictureScale: pictureScale, searchCatalog: searchCatalog, youtubeSearchTarget: youtubeSearchTarget, createSwitchScheduler: createSwitchScheduler, createPlayer: createPlayer };
}));

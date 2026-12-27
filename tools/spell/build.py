import os,sys,struct,gzip,math,json; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from base import *; from words import *
extra={}
FORCE='כלכך אפעם אפחד ליפני משהוא שאלא כטיבה לכטוב הרבא מעוד'.split()
W={w for w in W if '-' not in w}
for w in [w for w in FIX if ok(w) or w in W]: w in FORCE or FIX.pop(w)
for w in W: extra[w]='a'
P1=('ה','ב','ל','מ','ש','ו','כ','וה','שה','מה','וב','ול','בה')
def fixed(w):
    if w in FIX or w in NO: return True
    return any(w.startswith(p) and w[len(p):] in FIX for p in P1)
un=[w for w,f in sorted(F.items(),key=lambda x:-x[1]) if heb.match(w) and not ok(w)][:2600]
bare=set(un)
# איות שהרשימה השכיחה מכילה אבל הוא טעות: יי/וו מיותר או תחילית מי/ני - לא מכניסים
def sus(w):
    for a,b in(('ויי','וי'),('יי','י'),('אי','א'),('מי','מ'),('ני','נ')):
        v=w.replace(a,b,1)
        if v!=w and len(w)>4 and ok(v) and F.get(v,0)>F[w]*3: return v
    return None
sl=[]
for w in un:
    if len(w)<4 or fixed(w): continue
    v=sus(w)
    if v: sl.append(w+'>'+v); continue
    extra.setdefault(w,'a' if w[0] not in 'והבלמשכ' or len(w)>4 else '')
print('suspicious dropped',len(sl),' '.join(sl))
D.update({w:c for w,c in extra.items() if w not in D or 'j' in D[w]})
for w in list(D):
    if w in FIX: del D[w]; print('removed from dict',w)
CL=['','a','b','c','d','ej','f','gj','h','i']
ALPH='אבגדהוזחטיךכלםמןנסעףפץצקרשת\'"'
def dawg(items,name):
    # items: {word:int class>=1}
    ws=sorted(items,key=lambda w:[ALPH.index(c) for c in w])
    reg={}; root=[{}]; # incremental
    class N: __slots__=('e',)
    r=N(); r.e={}
    stack=[r]; prev=''
    canon={}
    def close(k):
        while len(stack)-1>k:
            ch=stack.pop(); par=stack[-1]; key=tuple((c,x[0],id(x[1])if x[1] else 0) for c,x in ch.e.items())
            if ch.e:
                if key in canon: ch=canon[key]
                else: canon[key]=ch
            c=prev[len(stack)-1]
            par.e[c][1]=ch if ch.e else None
    for w in ws:
        k=0
        while k<len(w) and k<len(prev) and w[k]==prev[k]: k+=1
        close(k)
        for i in range(k,len(w)):
            n=N(); n.e={}; stack[-1].e[w[i]]=[0,n]; stack.append(n)
        stack[-2].e[w[-1]][0]=items[w]; prev=w
    close(0)
    # layout
    pos={}; order=[]; q=[r]; pos[id(r)]=0; off=0
    # index 0 = null sentinel; root at 1
    off=1; pos={}
    def add(n):
        nonlocal off
        pos[id(n)]=off; off+=len(n.e); order.append(n)
    add(r); i=0
    while i<len(order):
        for c,x in order[i].e.items():
            if x[1] is not None and id(x[1]) not in pos: add(x[1])
        i+=1
    out=[0]*off
    for n in order:
        p=pos[id(n)]; L=list(n.e.items())
        for j,(c,x) in enumerate(L):
            out[p+j]=(ALPH.index(c)|(1<<5 if j==len(L)-1 else 0)|(x[0]<<6)|((pos[id(x[1])] if x[1] is not None else 0)<<10))
    assert off<(1<<22)
    print(name,len(items),'edges',off)
    # planar by byte: compresses better
    b=struct.pack('<%dI'%off,*out)
    return off,b''.join(b[k::4] for k in range(4))
assert all(c in ALPH for w in D for c in w)
main={w:CL.index(c)+1 for w,c in D.items()}
n1,b1=dawg(main,'main')
# שכיחות: דירוג להצעות
fr={}
for w,f in F.items():
    if heb.match(w) and f>1.2e-6 and ok(w) and w not in FIX and w not in NEVER: fr[w]=max(1,min(15,int(round((math.log10(f)+6)*3.5))+1))
for w in W:
    if w not in fr and re.match("^[א-ת']+$",w): fr[w]=5
n2,b2=dawg(fr,'freq')
meta=json.dumps({'fix':FIX,'never':NEVER,'pre':{CL.index(k if k not in('e','g') else k+'j')+1:sorted(pre[k],key=lambda s:(len(s),s)) for k in 'abcdefghi'}},ensure_ascii=False,separators=(',',':')).encode()
while len(meta)%4: meta+=b' '
raw=struct.pack('<4I',0x5048,n1,n2,len(meta))+meta+b1+b2
z=gzip.compress(raw,9,mtime=0); open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','..','spell','he.dat'),'wb').write(z); print('raw',len(raw),'gz',len(z))

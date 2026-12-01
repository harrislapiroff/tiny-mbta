import gzip,struct,mapbox_vector_tile as mvt, pickle, collections
b=gzip.decompress(open('tiles.bin.gz','rb').read())
i=0; tiles=[]
while i<len(b):
    x,y,l=struct.unpack_from('<III',b,i); i+=12
    d=mvt.decode(b[i:i+l], default_options={'y_coord_down':True}); i+=l
    tiles.append((x,y,d))
pickle.dump(tiles,open('tiles.pkl','wb'))
cnt=collections.Counter(); props=collections.defaultdict(collections.Counter)
for x,y,d in tiles:
    for ln,L in d.items():
        for f in L['features']:
            cnt[ln]+=1
            p=f['properties']
            key=(p.get('class'),p.get('subclass'),p.get('brunnel')) if ln!='building' else ('bld',)
            props[ln][key]+=1
print(cnt)
for ln,c in props.items():
    print(ln, c.most_common(60))
x,y,d=tiles[70]; f=d['building']['features'][0]; print(d['building'].get('extent'), f.get('id'), f['properties'], str(f['geometry'])[:200])
